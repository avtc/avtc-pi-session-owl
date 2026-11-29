// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Observation reuse across a session family. Before it observes a stretch it
// shares with another member of its family, a conversation's Observer takes
// the whole observation entries that member already persisted there. An entry
// is taken only when it covers whole render groups of one fork-point segment
// and every record of it cites entries of that range alone: it is then valid
// verbatim in the importer's branch. The importer writes it into its own
// store as its Observer would have written it; the source's tree is never
// copied.

import type { RenderGroup } from "../../core/src/format/chunk.js";
import { log } from "../../core/src/log.js";
import { decodeObservation, type ObservationEntry, RESCAN_MODE_REUSE } from "../../core/src/store/codecs.js";
import type { Importance } from "../../core/src/types.js";
import { errDetail } from "../log/err-detail.js";
import { agentIdOfKey, conversationKey, getCachedConfigDir, sessionDirPath } from "../state.js";
import type { FsAdapter } from "../storage/fs-adapter.js";
import { compareFoldOrder, foldLedger, type LedgerRecord } from "../storage/ledger.js";
import { loadedContextOf, peekSessionStorage } from "../storage/session-storage.js";
import { forkKeysOf } from "./registry.js";

/** A family member's persisted observation entry. */
export interface FamilyObservation {
  /** The member's conversation key. */
  readonly from: string;
  readonly entry: ObservationEntry & { readonly coversFromId: string };
  /** When the member persisted it. */
  readonly ts: number;
}

/** The family's persisted observation entries by the first entry each covers. */
export type FamilyObservations = ReadonlyMap<string, readonly FamilyObservation[]>;

/** No family member has persisted anything. */
export const NO_FAMILY_OBSERVATIONS: FamilyObservations = new Map();

/** One record of an imported entry, as the importer's Observer persists it. */
interface ImportedRecord {
  readonly summary: string;
  readonly importance: Importance;
  readonly sourceEntryIds: string[];
}

/** An entry to import: the member it comes from, its range and its records
 *  (none for an empty verdict). */
export interface PlannedImport {
  readonly from: string;
  readonly firstEntryId: string;
  readonly lastEntryId: string;
  readonly records: readonly ImportedRecord[];
}

/** A segment's imports in branch order and the first render group left to
 *  observe. */
export interface ImportPlan {
  readonly imports: readonly PlannedImport[];
  readonly restFrom: number;
}

const FIRST_GROUP = 0;
const NEXT = 1;
const NO_TOKENS = 0;
const NONE = 0;
/** The ledger kind of a `/owl:rescan` marker. */
const RESCAN_KIND = "rescan";
/** The separators of an entry's content key (never in a summary). */
const FIELD_SEPARATOR = "\u0001";
const RECORD_SEPARATOR = "\u0000";

/**
 * The imports of a segment's render groups. From the first group on, an
 * entry is taken when it starts at the current group, ends at the last block
 * of that group or a later one, and every record decodes and cites only
 * entries of the groups it covers — of several, one with records over an
 * empty verdict (whatever their reach: an empty verdict may be a degraded
 * pass), then the one reaching furthest, then the newer (a later observation
 * of a range repairs an earlier one). The plan stops at the first group no
 * such entry starts at: the frontier only moves forward, so a match past an
 * unobserved group is never taken.
 */
export function planImports(groups: readonly RenderGroup[], family: FamilyObservations): ImportPlan {
  const imports: PlannedImport[] = [];
  if (family.size === 0) return { imports, restFrom: FIRST_GROUP };
  const endOf = new Map<string, number>();
  groups.forEach((group, index) => {
    const last = group.blocks[group.blocks.length - 1];
    if (last !== undefined) endOf.set(last.entryId, index);
  });
  let at = FIRST_GROUP;
  while (at < groups.length) {
    const first = groups[at]?.blocks[FIRST_GROUP];
    if (first === undefined) break;
    const best = furthestImportAt(groups, at, family.get(first.entryId) ?? [], endOf);
    if (best === null) break;
    imports.push(best.planned);
    at = best.end + NEXT;
  }
  return { imports, restFrom: at };
}

function furthestImportAt(
  groups: readonly RenderGroup[],
  at: number,
  candidates: readonly FamilyObservation[],
  endOf: ReadonlyMap<string, number>,
): { planned: PlannedImport; end: number } | null {
  let best: (Ranked & { readonly planned: PlannedImport }) | null = null;
  for (const candidate of candidates) {
    const end = endOf.get(candidate.entry.coversUpToId);
    if (end === undefined || end < at) continue;
    const ranked: Ranked = { end, ts: candidate.ts, hasRecords: candidate.entry.records.length > 0 };
    if (best !== null && !outranks(ranked, best)) continue;
    const records = recordsWithin(candidate.entry, groups.slice(at, end + NEXT));
    if (records === null) continue;
    best = {
      ...ranked,
      planned: {
        from: candidate.from,
        firstEntryId: candidate.entry.coversFromId,
        lastEntryId: candidate.entry.coversUpToId,
        records,
      },
    };
  }
  return best === null ? null : { planned: best.planned, end: best.end };
}

/** A candidate's standing: whether it holds records, how far it reaches,
 *  when it was persisted. */
interface Ranked {
  readonly hasRecords: boolean;
  readonly end: number;
  readonly ts: number;
}

/** Whether a candidate replaces the best so far: records over an empty
 *  verdict, then the further reach, then the newer. */
function outranks(candidate: Ranked, best: Ranked): boolean {
  if (candidate.hasRecords !== best.hasRecords) return candidate.hasRecords;
  if (candidate.end !== best.end) return candidate.end > best.end;
  return candidate.ts > best.ts;
}

/** The entry's records when each decodes and cites only the covered groups'
 *  entries; null otherwise. */
function recordsWithin(entry: ObservationEntry, covered: readonly RenderGroup[]): ImportedRecord[] | null {
  const ids = new Set(covered.flatMap((group) => group.blocks.map((block) => block.entryId)));
  const records: ImportedRecord[] = [];
  for (const raw of entry.records) {
    const obs = decodeObservation(raw);
    if (obs === null || obs.sourceEntryIds.some((id) => !ids.has(id))) return null;
    records.push({ summary: obs.summary, importance: obs.importance, sourceEntryIds: [...obs.sourceEntryIds] });
  }
  return records;
}

// ---- the family's persisted observations ---------------------------------------------

/** The members a conversation of the session may import from: the main
 *  conversation and every known fork, itself excepted. */
function membersOf(sessionId: string, selfKey: string): string[] {
  return [conversationKey(sessionId, null), ...forkKeysOf(sessionId)].filter((key) => key !== selfKey);
}

/** A member's own records, in parts: from its loaded context when it has
 *  one, else read from its directory — with a resident member's unflushed
 *  records. A fork's base is never read through it: those records are its
 *  ancestors' own, read from them. */
async function ownRecordsOf(
  key: string,
  sessionId: string,
  fs: FsAdapter,
): Promise<readonly (readonly LedgerRecord[])[]> {
  const storage = peekSessionStorage(key);
  const context = storage === undefined ? null : loadedContextOf(storage, sessionId);
  if (storage !== undefined && context !== null) return [context.recordsRef.own, storage.ledger.liveRecords()];
  const configDir = getCachedConfigDir();
  const dir = storage?.dir ?? (configDir === null ? null : sessionDirPath(configDir, sessionId, agentIdOfKey(key)));
  if (dir === null) return [];
  const fold = await foldLedger(storage?.fs ?? fs, dir);
  return [fold.records, storage?.ledger.liveRecords() ?? []];
}

/** The latest plain rescan record among a conversation's records (a
 *  reuse-mode rescan keeps the observations). */
function lastPlainRescanOf(parts: Iterable<Iterable<LedgerRecord>>): LedgerRecord | null {
  let last: LedgerRecord | null = null;
  for (const records of parts) {
    for (const record of records) {
      if (record.kind !== RESCAN_KIND) continue;
      if ((record.payload as { mode?: unknown } | null)?.mode === RESCAN_MODE_REUSE) continue;
      if (last === null || compareFoldOrder(record, last) > 0) last = record;
    }
  }
  return last;
}

/** Whether a record was written after a rescan (always, with none). */
function after(record: LedgerRecord, rescan: LedgerRecord | null): boolean {
  return rescan === null || compareFoldOrder(record, rescan) > 0;
}

function observationOf(record: LedgerRecord): FamilyObservation["entry"] | null {
  if (record.kind !== "observation") return null;
  const payload = record.payload as Partial<ObservationEntry> | null;
  if (payload === null || typeof payload !== "object") return null;
  const { coversFromId, coversUpToId, records } = payload;
  if (typeof coversFromId !== "string" || typeof coversUpToId !== "string" || !Array.isArray(records)) return null;
  return { coversFromId, coversUpToId, records, tokenCount: payload.tokenCount ?? NO_TOKENS };
}

/** What an observation entry says, the same in each of its copies (an
 *  import mints fresh ids): its range and its records' summaries and
 *  sources. */
function contentOf(entry: FamilyObservation["entry"]): string {
  const records = (entry.records as ReadonlyArray<Partial<ImportedRecord> | null>).map((record) => {
    const sources = Array.isArray(record?.sourceEntryIds) ? [...record.sourceEntryIds].sort() : [];
    return `${String(record?.summary ?? "")}${FIELD_SEPARATOR}${sources.join(",")}`;
  });
  return [entry.coversFromId, entry.coversUpToId, ...records].join(RECORD_SEPARATOR);
}

/** Add what one conversation's last plain rescan voided — its entries up to
 *  the rescan — to `voided`, by content. */
function addVoided(parts: Iterable<Iterable<LedgerRecord>>, rescan: LedgerRecord | null, voided: Set<string>): void {
  if (rescan === null) return;
  for (const records of parts) {
    for (const record of records) {
      const entry = observationOf(record);
      if (entry !== null && !after(record, rescan)) voided.add(contentOf(entry));
    }
  }
}

/**
 * The observation entries the session's other members persisted, by the
 * first entry each covers. A plain rescan voids what came before it: a
 * member's entries before its own last one, every entry before the
 * importer's (`importer` — the importer's own records; the members may hold
 * copies of its discarded observations), and any copy of an entry a rescan
 * voided — a copy is written later than its original, so only its content
 * tells it. A member whose records cannot be read is skipped (its stretches
 * are then observed again).
 */
export async function familyObservationsOf(
  sessionId: string,
  selfKey: string,
  fs: FsAdapter,
  importer: readonly (readonly LedgerRecord[])[],
): Promise<FamilyObservations> {
  const importerRescan = lastPlainRescanOf(importer);
  const voided = new Set<string>();
  addVoided(importer, importerRescan, voided);
  const members: Array<{ key: string; parts: readonly (readonly LedgerRecord[])[]; rescan: LedgerRecord | null }> = [];
  for (const key of membersOf(sessionId, selfKey)) {
    try {
      const parts = await ownRecordsOf(key, sessionId, fs);
      const rescan = lastPlainRescanOf(parts);
      addVoided(parts, rescan, voided);
      addVoided(parts, importerRescan, voided); // its copies elsewhere go too
      members.push({ key, parts, rescan });
    } catch (err) {
      log.warn(`fork reuse: the observations of ${key} could not be read: ${errDetail(err)}`);
    }
  }
  const byFirst = new Map<string, FamilyObservation[]>();
  for (const { key, parts, rescan } of members) {
    for (const records of parts) {
      for (const record of records) {
        const entry = observationOf(record);
        if (entry === null || !after(record, rescan) || !after(record, importerRescan)) continue;
        if (voided.size > NONE && voided.has(contentOf(entry))) continue;
        const list = byFirst.get(entry.coversFromId) ?? [];
        list.push({ from: key, entry, ts: record.ts });
        byFirst.set(entry.coversFromId, list);
      }
    }
  }
  return byFirst;
}
