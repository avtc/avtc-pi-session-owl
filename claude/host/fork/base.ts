// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The fork base: the parent conversation's served state at the fork moment,
// cut at the fork point — the parent rows through `parentLastUuid` and every
// parent record that existed then. Records are cut by identity (a
// per-producer high-water mark): the fold never drops a record, so a cut by
// branch position would let the parent's later records in. The arrays are
// frozen copies: the parent's later rows and records never enter a base. The
// row objects themselves are shared with the parent's mirror (a rewind's
// edge patch rewrites them in place — the pre-fork rows' edges stay as they
// are). The descriptor in the fork's directory is the base's durable
// definition; the in-memory base is a cache of it.

import { log } from "../../core/src/log.js";
import type { FsAdapter } from "../storage/fs-adapter.js";
import { type LedgerRecord, recordIdOf } from "../storage/ledger.js";
import type { MirroredRow } from "../storage/mirror.js";
import type { ForkPoint } from "./detect.js";

/** Per producer: the newest seq that belongs to the base. */
export type HighWater = Readonly<Record<string, number>>;

export interface ForkBase {
  parentKey: string;
  parentSessionId: string;
  parentAgentId: string | null;
  parentLastUuid: string;
  hw: HighWater;
  /** The parent's served rows through the fork point (arrival order). */
  rows: readonly MirroredRow[];
  /** The parent's records within the high-water mark (inherited ones too). */
  records: readonly LedgerRecord[];
  /** The parent's row arrival order at the cut, served rows or not (its own
   *  base's included): the axis the parent places its records by — a record
   *  anchored at a row the base's rows leave out keeps its parent position. */
  arrival: readonly string[];
  /** The parent's own directory (its records' snapshot parts live there). */
  parentDir: string;
  /** The writer directory of each record the PARENT inherited (a fork of a
   *  fork: the grandparent's records resolve their parts there). */
  inheritedDirs: ReadonlyMap<string, string>;
  createdAt: number;
}

/** The directory holding a base record's snapshot parts. */
export function partsDirOf(base: ForkBase, record: LedgerRecord): string {
  return base.inheritedDirs.get(recordIdOf(record)) ?? base.parentDir;
}

/** What a load serves ahead of its own state from a base: its rows, its
 *  records, where each record's snapshot parts live, and the arrival order
 *  the records are placed by. */
export function inheritedOf(base: ForkBase): {
  rows: readonly MirroredRow[];
  records: readonly LedgerRecord[];
  partsDirOf: (record: LedgerRecord) => string;
  arrival: readonly string[];
} {
  return {
    rows: base.rows,
    records: base.records,
    partsDirOf: (record) => partsDirOf(base, record),
    arrival: base.arrival,
  };
}

/** The parent's row reads a base needs. */
export interface ParentRowSource {
  rowByUuid(uuid: string): MirroredRow | undefined;
  arrivalOrder(): string[];
  servedBranch(leafId: string): string[] | null;
}

/**
 * The parent rows through the fork point: the branch the parent serves
 * through it (`branchThrough` — the prepared context's view with a rewind's
 * live branch applied — when the parent's context is loaded, else the
 * mirror's chain), keeping only rows that arrived no later than the point (a
 * result attached to an on-chain row but arriving after the point belongs to
 * the parent's later turn). Null when the parent does not know the point.
 */
export function baseRowsOf(
  mirror: ParentRowSource,
  branchThrough: ((leafId: string) => string[] | null) | null,
  parentLastUuid: string,
): readonly MirroredRow[] | null {
  const order = branchThrough?.(parentLastUuid) ?? mirror.servedBranch(parentLastUuid);
  if (order === null) return null;
  const arrival = mirror.arrivalOrder();
  const pointAt = arrival.indexOf(parentLastUuid);
  if (pointAt < 0) return null;
  const arrivedBy = new Set(arrival.slice(0, pointAt + 1));
  const rows: MirroredRow[] = [];
  for (const uuid of order) {
    if (!arrivedBy.has(uuid)) continue;
    const row = mirror.rowByUuid(uuid);
    if (row !== undefined) rows.push(row);
  }
  return Object.freeze(rows);
}

/** The parent's live writer at the fork moment: everything it wrote so far
 *  belongs to the base, nothing it writes later does. */
export interface LiveWriterMark {
  producerId: string;
  lastSeq: number;
}

/**
 * The high-water mark over the parent's records at hand: per producer, its
 * newest seq — except the parent's live writer, capped at its mark (records
 * at hand may have been read after the fork moment; a closed producer never
 * writes again, the live one is cut where it stood).
 */
export function highWaterOf(records: Iterable<LedgerRecord>, live: LiveWriterMark | null): Record<string, number> {
  const hw: Record<string, number> = {};
  for (const r of records) {
    if (live !== null && r.producerId === live.producerId) continue;
    const max = hw[r.producerId];
    if (max === undefined || r.seq > max) hw[r.producerId] = r.seq;
  }
  if (live !== null) hw[live.producerId] = live.lastSeq;
  return hw;
}

/** The records within a high-water mark (a producer it does not name wrote
 *  after the fork moment — excluded). */
export function withinHighWater(records: Iterable<LedgerRecord>, hw: HighWater): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (const r of records) {
    const max = hw[r.producerId];
    if (max !== undefined && r.seq <= max) out.push(r);
  }
  return out;
}

export interface ForkBaseInputs {
  point: ForkPoint;
  parentSessionId: string;
  parentDir: string;
  rows: readonly MirroredRow[];
  /** The parent's row arrival order its records are placed by. */
  arrival: readonly string[];
  /** The parent's own records at hand (its fold ∪ its live records; a fold
   *  read after the fork moment is cut by the live writer's mark). */
  ownRecords: readonly LedgerRecord[];
  live: LiveWriterMark | null;
  /** The parent's own base when the parent is itself a fork. */
  parentBase: ForkBase | null;
  createdAt: number;
}

/** The parent's base records (each with its writer directory) joined by the
 *  parent's own records within the mark — an own record repeating an
 *  inherited identity (a loaded fork parent serves its base too) counts once. */
function joinRecords(
  parentBase: ForkBase | null,
  ownRecords: readonly LedgerRecord[],
  hw: HighWater,
): { records: readonly LedgerRecord[]; inheritedDirs: ReadonlyMap<string, string> } {
  const byId = new Map<string, LedgerRecord>();
  const inheritedDirs = new Map<string, string>();
  for (const r of parentBase?.records ?? []) {
    const id = recordIdOf(r);
    byId.set(id, r);
    if (parentBase !== null) inheritedDirs.set(id, partsDirOf(parentBase, r));
  }
  for (const r of withinHighWater(ownRecords, hw)) {
    const id = recordIdOf(r);
    if (!byId.has(id)) byId.set(id, r);
  }
  return { records: Object.freeze([...byId.values()]), inheritedDirs };
}

/** Assemble a frozen base from the parent's state at the fork moment. */
export function forkBaseFrom(inputs: ForkBaseInputs): ForkBase {
  // A fold read after the fork moment may hold a writer the parent opened
  // since (its storage re-created): no record another producer than the live
  // one wrote after the cut was the parent's state at the fork.
  const { live, createdAt } = inputs;
  const atFork = inputs.ownRecords.filter((r) => r.producerId === live?.producerId || r.ts <= createdAt);
  const own = highWaterOf(atFork, live);
  const inherited = inputs.parentBase;
  const hw: Record<string, number> = { ...(inherited?.hw ?? {}) };
  for (const [producer, seq] of Object.entries(own)) {
    const prior = hw[producer];
    hw[producer] = prior === undefined ? seq : Math.max(prior, seq);
  }
  const { records, inheritedDirs } = joinRecords(inherited, atFork, hw);
  return Object.freeze({
    parentKey: inputs.point.parentKey,
    parentSessionId: inputs.parentSessionId,
    parentAgentId: inputs.point.parentAgentId,
    parentLastUuid: inputs.point.parentLastUuid,
    hw: Object.freeze(hw),
    rows: inputs.rows,
    records,
    arrival: Object.freeze([...inputs.arrival]),
    parentDir: inputs.parentDir,
    inheritedDirs,
    createdAt: inputs.createdAt,
  });
}

export interface RestoredBaseInputs {
  descriptor: ForkDescriptor;
  parentKey: string;
  parentDir: string;
  /** The parent's served rows through the descriptor's fork point. */
  rows: readonly MirroredRow[];
  /** The parent's records as it serves them now (cut by the descriptor's
   *  mark: everything the parent wrote after the fork moment drops). */
  records: readonly LedgerRecord[];
  /** The parent's row arrival order its records are placed by. */
  arrival: readonly string[];
  /** The parent's own base when the parent is itself a fork. */
  parentBase: ForkBase | null;
}

/** Re-assemble a base from its descriptor: the descriptor's mark cuts the
 *  parent's records as they are served now. */
export function restoredBaseFrom(inputs: RestoredBaseInputs): ForkBase {
  const d = inputs.descriptor;
  const { records, inheritedDirs } = joinRecords(inputs.parentBase, inputs.records, d.hw);
  return Object.freeze({
    parentKey: inputs.parentKey,
    parentSessionId: d.parentSessionId,
    parentAgentId: d.parentAgentId,
    parentLastUuid: d.parentLastUuid,
    hw: Object.freeze({ ...d.hw }),
    rows: inputs.rows,
    records,
    arrival: Object.freeze([...inputs.arrival]),
    parentDir: inputs.parentDir,
    inheritedDirs,
    createdAt: d.createdAt,
  });
}

// ---- the descriptor ----------------------------------------------------------------

/** The descriptor's name in the fork's directory — outside every directory
 *  reader's pattern (mirror batches, tail anchors, ledger batches, snapshot
 *  parts named by their records). */
export const FORK_BASE_FILENAME = "fork-base.json";

export interface ForkDescriptor {
  v: 1;
  parentSessionId: string;
  parentAgentId: string | null;
  parentLastUuid: string;
  hw: HighWater;
  createdAt: number;
}

export function forkDescriptorOf(base: ForkBase): ForkDescriptor {
  return {
    v: 1,
    parentSessionId: base.parentSessionId,
    parentAgentId: base.parentAgentId,
    parentLastUuid: base.parentLastUuid,
    hw: base.hw,
    createdAt: base.createdAt,
  };
}

/** A descriptor parsed from its file text (null for any other shape). */
export function parseForkDescriptor(text: string): ForkDescriptor | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const d = value as Record<string, unknown>;
  if (d.v !== 1) return null;
  if (typeof d.parentSessionId !== "string" || typeof d.parentLastUuid !== "string") return null;
  if (d.parentAgentId !== null && typeof d.parentAgentId !== "string") return null;
  if (typeof d.createdAt !== "number") return null;
  if (typeof d.hw !== "object" || d.hw === null || Array.isArray(d.hw)) return null;
  const hw: Record<string, number> = {};
  for (const [producer, seq] of Object.entries(d.hw as Record<string, unknown>)) {
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return null;
    hw[producer] = seq;
  }
  return {
    v: 1,
    parentSessionId: d.parentSessionId,
    parentAgentId: d.parentAgentId,
    parentLastUuid: d.parentLastUuid,
    hw,
    createdAt: d.createdAt,
  };
}

/** Write a base's descriptor into the fork's directory (rejects on failure). */
export async function writeForkDescriptor(fs: FsAdapter, forkDir: string, base: ForkBase): Promise<void> {
  await fs.writeText(`${forkDir}/${FORK_BASE_FILENAME}`, `${JSON.stringify(forkDescriptorOf(base))}\n`);
}

/** Read a fork's descriptor: null when absent or unparseable (logged); a
 *  present file that cannot be read rejects — a fork is never taken for a
 *  loop without one on a failed read. The file is read first: the storage
 *  adapter answers a failed stat as a missing file, so a stat alone never
 *  decides that the file is absent. */
export async function readForkDescriptor(fs: FsAdapter, forkDir: string): Promise<ForkDescriptor | null> {
  const path = `${forkDir}/${FORK_BASE_FILENAME}`;
  let text: string;
  try {
    text = await fs.readText(path);
  } catch (err) {
    if ((await fs.stat(path)) === null) return null;
    throw err;
  }
  const descriptor = parseForkDescriptor(text);
  if (descriptor === null) log.warn(`fork: descriptor ${path} is unparseable — read as no descriptor`);
  return descriptor;
}
