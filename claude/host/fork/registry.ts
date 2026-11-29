// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { log } from "../../core/src/log.js";
import { getCapture, residentCaptures } from "../capture/append-handler.js";
import type { ClaudeRow } from "../capture/grouper.js";
import { errDetail } from "../log/err-detail.js";
import { loadStoreState } from "../start/backfill.js";
import { sessionLaneSettled } from "../start/compact-mirror.js";
import { ledgerHealSettled } from "../start/ledger-heal.js";
import { conversationKey, getCachedConfigDir, sessionDirPath } from "../state.js";
import type { FsAdapter } from "../storage/fs-adapter.js";
import { foldLedger, type LedgerRecord, LedgerWriter } from "../storage/ledger.js";
import { type MirroredRow, MirrorWriter } from "../storage/mirror.js";
import { getSessionStorage, peekSessionStorage } from "../storage/session-storage.js";
import {
  baseRowsOf,
  type ForkBase,
  type ForkDescriptor,
  forkBaseFrom,
  partsDirOf,
  readForkDescriptor,
  restoredBaseFrom,
  writeForkDescriptor,
} from "./base.js";
import {
  type ForkContextRef,
  type ForkPoint,
  forkSpawnOf,
  forkTranscriptPath,
  type ParentCandidate,
  parseForkContextRef,
  resolveForkPoint,
} from "./detect.js";
// The fork registry: what is known about each fork loop's base, keyed by the
// fork's conversation key. Filled at the fork's first row; a fork point that
// cannot be resolved from the parent rows waits PENDING for the fork
// transcript's reference line (read again on the timer lane); a known point
// whose parent records must be read first waits PENDING with its rows cut.
// Each settles as ready (the base is cut and its descriptor written) or
// unavailable (the fork serves its own state only). An entry outlives the
// loop's per-turn release and is dropped at the subagent's handoff and at
// session end; a resumed fork restores its base from its descriptor (PENDING
// meanwhile), cutting its parent's served state with the descriptor's mark —
// from the parent's memory when it is loaded, else from its directory (a
// parent fork's own base restored the same way, one level up). Every detected
// or restored fork's point stays known to its session until session end: the
// session's conversations cut their Observer gaps there.

/** `toolUseId` is null for a base restored from its descriptor. */
export type ForkState =
  | { status: "ready"; toolUseId: string | null; point: ForkPoint; base: ForkBase }
  | { status: "pending"; toolUseId: string | null; point: ForkPoint | null; rows: readonly MirroredRow[] | null }
  | { status: "unavailable"; toolUseId: string | null; reason: string };

/** A base cut from the parent at a fork point: at once (the parent's records
 *  are at hand), later (its records must be read first — the rows are cut
 *  already), or not at all. */
export type BaseCut =
  | { kind: "ready"; base: ForkBase }
  | { kind: "later"; rows: readonly MirroredRow[]; base: Promise<ForkBase | null> }
  | { kind: "none"; reason: string };

export interface ForkDetectDeps {
  /** The parent candidates, re-read at every attempt (main first). */
  candidates(): ParentCandidate[];
  /** The fork transcript path (null when the session transcript is unknown). */
  transcriptPath: string | null;
  /** Read a file's text (a failed read rejects). */
  readText(path: string): Promise<string>;
  /** Run a callback later on the timer lane (off every hook budget). */
  after(ms: number, fn: () => void): void;
  /** Cut the parent's state at a resolved fork point. */
  cutBase(point: ForkPoint): BaseCut;
  /** Persist a ready base's descriptor (a rejection is logged). */
  persist(base: ForkBase): Promise<void>;
}

/** The timer-lane re-reads of a PENDING fork's reference line. */
export const FORK_REF_RETRY_MS: readonly number[] = [250, 500, 1000, 2000, 4000];
const FIRST_RETRY = 0;

/** The producer id of the read-only writers a cold restore loads an
 *  ancestor's directory through (they never flush). */
const RESTORE_PRODUCER = "fork-restore";

const forks = new Map<string, ForkState>();
/** A fork's first-row detection in flight: its later rows wait for it, so
 *  the base lands before any of them is captured. */
const gates = new Map<string, Promise<void>>();
/** Loops whose directory holds no descriptor (no fork) — until their handoff. */
const notForks = new Set<string>();
/** A restore in flight per fork (concurrent callers share it). */
const restores = new Map<string, Promise<ForkBase | null>>();
/** Callers waiting for a fork's entry to change. */
const waiters = new Map<string, Array<() => void>>();
/** Per session: each known fork's point (fork key → parentLastUuid). A point
 *  outlives its fork's handoff — the session's other conversations keep
 *  cutting their Observer gaps at it — and goes at session end. */
const familyPoints = new Map<string, Map<string, string>>();
const KEY_SEPARATOR = "|";

function sessionOfKey(key: string): string {
  const bar = key.indexOf(KEY_SEPARATOR);
  return bar < 0 ? key : key.slice(0, bar);
}

function noteForkPoint(key: string, point: ForkPoint): void {
  const sessionId = sessionOfKey(key);
  const points = familyPoints.get(sessionId) ?? new Map<string, string>();
  points.set(key, point.parentLastUuid);
  familyPoints.set(sessionId, points);
}

/** The fork points known in a session (detected or restored forks). */
export function forkPointsOf(sessionId: string): ReadonlySet<string> {
  return new Set(familyPoints.get(sessionId)?.values() ?? []);
}

/** The conversation keys of a session's known forks. */
export function forkKeysOf(sessionId: string): readonly string[] {
  return [...(familyPoints.get(sessionId)?.keys() ?? [])];
}

function wake(key: string): void {
  const list = waiters.get(key);
  if (list === undefined) return;
  waiters.delete(key);
  for (const resolve of list) resolve();
}

function setState(key: string, next: ForkState): void {
  forks.set(key, next);
  wake(key);
}

/** Resolves at the entry's next change (a settle, a re-pend, a release). */
function changeOf(key: string): Promise<void> {
  return new Promise((resolve) => {
    const list = waiters.get(key) ?? [];
    list.push(resolve);
    waiters.set(key, list);
  });
}

export function forkStateOf(key: string): ForkState | undefined {
  return forks.get(key);
}

/** Whether a fork's base is still unresolved (its capture of the initial
 *  prompt and its triggers must wait for the base). */
export function isForkPending(key: string): boolean {
  return forks.get(key)?.status === "pending";
}

/** The detection a fork's later rows wait for (undefined when none runs). */
export function forkGate(key: string): Promise<void> | undefined {
  return gates.get(key);
}

async function readRef(deps: ForkDetectDeps): Promise<ForkContextRef | null> {
  if (deps.transcriptPath === null) return null;
  try {
    return parseForkContextRef(await deps.readText(deps.transcriptPath));
  } catch {
    return null; // not written yet, or moved — the parent rows answer alone
  }
}

function describe(point: ForkPoint): string {
  const parent = point.parentAgentId === null ? "main" : `agent=${point.parentAgentId}`;
  return `parent=${parent} parentLastUuid=${point.parentLastUuid} basis=${point.basis}`;
}

function unavailable(key: string, toolUseId: string | null, reason: string): ForkState {
  const next: ForkState = { status: "unavailable", toolUseId, reason };
  setState(key, next);
  log.info(`fork: base unavailable key=${key} — ${reason}; the fork serves its own state`);
  return next;
}

function ready(key: string, toolUseId: string, point: ForkPoint, base: ForkBase, deps: ForkDetectDeps): ForkState {
  const next: ForkState = { status: "ready", toolUseId, point, base };
  setState(key, next);
  log.info(`fork: base ready key=${key} rows=${base.rows.length} records=${base.records.length}`);
  void deps.persist(base).catch((err: unknown) => {
    log.warn(`fork: base descriptor write failed key=${key}: ${errDetail(err)}`);
  });
  return next;
}

/** A fork point is known: cut the parent's state at it. */
function settle(key: string, toolUseId: string, point: ForkPoint, deps: ForkDetectDeps): ForkState {
  if (point.derivedUuid !== null && point.refUuid !== null && point.derivedUuid !== point.refUuid) {
    log.info(
      `fork: fork point mismatch key=${key} derived=${point.derivedUuid} ref=${point.refUuid} — ${
        point.basis === "ref" ? "the reference wins" : "the reference row is unknown to the parent; derived stands"
      }`,
    );
  }
  log.info(`fork: detected key=${key} ${describe(point)}`);
  noteForkPoint(key, point);
  const cut = deps.cutBase(point);
  if (cut.kind === "none") return unavailable(key, toolUseId, cut.reason);
  if (cut.kind === "ready") return ready(key, toolUseId, point, cut.base, deps);
  const pending: ForkState = { status: "pending", toolUseId, point, rows: cut.rows };
  setState(key, pending);
  log.info(`fork: base pending key=${key} — the parent's records are read first`);
  void cut.base.then(
    (base) => {
      if (forks.get(key) !== pending) return; // released meanwhile
      if (base === null) unavailable(key, toolUseId, "the parent's records could not be cut");
      else ready(key, toolUseId, point, base, deps);
    },
    (err: unknown) => {
      if (forks.get(key) !== pending) return;
      unavailable(key, toolUseId, `the parent's records could not be read: ${errDetail(err)}`);
    },
  );
  return pending;
}

function retryPending(key: string, toolUseId: string, pending: ForkState, deps: ForkDetectDeps, attempt: number): void {
  const delay = FORK_REF_RETRY_MS[attempt];
  if (delay === undefined) {
    unavailable(key, toolUseId, "the fork transcript's reference line never became readable");
    return;
  }
  deps.after(delay, () => {
    void (async () => {
      if (forks.get(key) !== pending) return; // released, re-detected or settled meanwhile
      const ref = await readRef(deps);
      if (forks.get(key) !== pending) return;
      const point = resolveForkPoint(deps.candidates(), toolUseId, ref);
      if (point !== null) settle(key, toolUseId, point, deps);
      else if (ref !== null) unavailable(key, toolUseId, `the parent row ${ref.parentLastUuid} is not resident`);
      else retryPending(key, toolUseId, pending, deps, attempt + 1);
    })().catch((err: unknown) => {
      log.warn(`fork: reference re-read failed key=${key}: ${errDetail(err)}`);
    });
  });
}

/**
 * Detect a fork loop's base at its first row. The parent rows answer
 * synchronously; the fork transcript's reference line is read once (it wins
 * on a mismatch the parent knows). With neither, the fork is PENDING and the
 * reference is re-read on the timer lane. Later rows of the same loop wait on
 * the returned detection (forkGate).
 */
export function detectFork(key: string, toolUseId: string, deps: ForkDetectDeps): Promise<ForkState> {
  // PENDING from the first moment: nothing may read the fork as baseless
  // while its reference line is being read
  const pending: ForkState = { status: "pending", toolUseId, point: null, rows: null };
  setState(key, pending);
  const run = (async (): Promise<ForkState> => {
    const ref = await readRef(deps);
    if (forks.get(key) !== pending) return forks.get(key) ?? pending; // released meanwhile
    const point = resolveForkPoint(deps.candidates(), toolUseId, ref);
    if (point !== null) return settle(key, toolUseId, point, deps);
    if (ref !== null) return unavailable(key, toolUseId, `the parent row ${ref.parentLastUuid} is not resident`);
    log.info(`fork: base pending key=${key} toolUseId=${toolUseId} — waiting for the fork transcript's reference`);
    retryPending(key, toolUseId, pending, deps, FIRST_RETRY);
    return pending;
  })();
  const gate = run.then(
    () => undefined,
    () => undefined,
  );
  gates.set(key, gate);
  void gate.then(() => {
    if (gates.get(key) === gate) gates.delete(key);
  });
  return run;
}

/** The conversations that may hold a fork's spawning row: the session's main
 *  conversation first, then its other resident loops (never the fork itself). */
function parentCandidatesFor(sessionId: string, forkKey: string): ParentCandidate[] {
  const mainKey = conversationKey(sessionId, null);
  const candidates: ParentCandidate[] = [];
  const main = getCapture(mainKey);
  if (main !== undefined) candidates.push({ key: mainKey, agentId: null, source: main.mirror });
  for (const cap of residentCaptures()) {
    if (cap.key === mainKey || cap.key === forkKey || !cap.key.startsWith(`${mainKey}|`)) continue;
    candidates.push({ key: cap.key, agentId: cap.key.slice(mainKey.length + 1), source: cap.mirror });
  }
  return candidates;
}

/** The platform reads a fork's first-row detection needs. */
export interface ForkRowIo {
  /** The session transcript path (null when unknown). */
  sessionTranscriptPath: string | null;
  readText(path: string): Promise<string>;
  after(ms: number, fn: () => void): void;
  now(): number;
}

/**
 * Cut a resident parent's state at a fork point: its served rows at once;
 * its records at once when its prepared context is loaded, else after its
 * ledger is folded on the timer lane — the live writer's mark is taken now,
 * so the later read cannot let the parent's post-fork records in.
 */
function cutFromParent(point: ForkPoint, sessionId: string, io: ForkRowIo): BaseCut {
  const storage = peekSessionStorage(point.parentKey);
  if (storage === undefined) return { kind: "none", reason: `the parent ${point.parentKey} holds no storage` };
  const parentState = forks.get(point.parentKey);
  if (parentState?.status === "pending") return { kind: "none", reason: "the parent fork's own base is still pending" };
  const parentBase = parentState?.status === "ready" ? parentState.base : null;
  const shared = storage.sharedPrepared;
  const prepared = shared !== null && shared !== undefined && shared.sessionId === sessionId ? shared.context : null;
  const rows = baseRowsOf(
    storage.mirror,
    prepared === null ? null : (leafId) => prepared.branchThrough(leafId),
    point.parentLastUuid,
  );
  if (rows === null) return { kind: "none", reason: `the parent does not serve the row ${point.parentLastUuid}` };
  const live = { producerId: storage.ledger.producerId, lastSeq: storage.ledger.lastSeq };
  const createdAt = io.now();
  const assemble = (ownRecords: readonly LedgerRecord[]): ForkBase =>
    forkBaseFrom({
      point,
      parentSessionId: sessionId,
      parentDir: storage.dir,
      rows,
      ownRecords,
      live,
      parentBase,
      createdAt,
    });
  if (prepared !== null) {
    return { kind: "ready", base: assemble([...prepared.recordsRef.flushed, ...storage.ledger.liveRecords()]) };
  }
  const base = new Promise<ForkBase>((resolve, reject) => {
    io.after(0, () => {
      foldLedger(storage.fs, storage.dir).then(
        (fold) => resolve(assemble([...fold.records, ...storage.ledger.liveRecords()])),
        reject,
      );
    });
  });
  return { kind: "later", rows, base };
}

// ---- restore ------------------------------------------------------------------------

/** A loop's own store files (a fork's descriptor lives there). */
export interface ForkStoreFiles {
  fs: FsAdapter;
  dir: string;
}

/**
 * The base a loop serves ahead of its own state: a ready fork's base; a
 * PENDING fork's once it settles; a fork with no entry (resumed after its
 * handoff, or after a restart) has its base restored from its descriptor.
 * Null for a loop that is no fork, whose base is unavailable, or that was
 * released while its base resolved.
 */
export async function forkBaseFor(key: string, files: ForkStoreFiles): Promise<ForkBase | null> {
  let state = forks.get(key);
  while (state?.status === "pending") {
    await changeOf(key);
    state = forks.get(key);
    if (state === undefined) return null; // released while it resolved
  }
  if (state?.status === "ready") return state.base;
  if (state?.status === "unavailable" || notForks.has(key)) return null;
  const inFlight = restores.get(key);
  if (inFlight !== undefined) return await inFlight;
  const run = restore(key, files);
  restores.set(key, run);
  void run.finally(() => {
    if (restores.get(key) === run) restores.delete(key);
  });
  return await run;
}

type Restored = { base: ForkBase; from: "memory" | "directory" } | { base: null; reason: string };

/** Read a loop's descriptor; a fork's base is then restored (PENDING
 *  meanwhile), a loop without one is remembered as no fork. */
async function restore(key: string, files: ForkStoreFiles): Promise<ForkBase | null> {
  const descriptor = await readForkDescriptor(files.fs, files.dir);
  if (forks.has(key)) return await forkBaseFor(key, files); // detected meanwhile
  if (descriptor === null) {
    notForks.add(key);
    return null;
  }
  const point: ForkPoint = {
    parentKey: conversationKey(descriptor.parentSessionId, descriptor.parentAgentId),
    parentAgentId: descriptor.parentAgentId,
    parentLastUuid: descriptor.parentLastUuid,
    basis: "descriptor",
    derivedUuid: null,
    refUuid: null,
  };
  const pending: ForkState = { status: "pending", toolUseId: null, point, rows: null };
  setState(key, pending);
  noteForkPoint(key, point);
  log.info(`fork: restoring key=${key} ${describe(point)}`);
  let restored: Restored;
  try {
    restored = await restoreFrom(descriptor, files.fs, new Set([key]));
  } catch (err) {
    restored = { base: null, reason: `the parent's state could not be read: ${errDetail(err)}` };
  }
  if (forks.get(key) !== pending) return null; // released meanwhile
  if (restored.base === null) {
    unavailable(key, null, restored.reason);
    return null;
  }
  setState(key, { status: "ready", toolUseId: null, point, base: restored.base });
  log.info(
    `fork: base restored key=${key} from=${restored.from} rows=${restored.base.rows.length} records=${restored.base.records.length}`,
  );
  return restored.base;
}

/** Cut a parent's served state with a descriptor: from the parent's memory
 *  when its context is loaded, else from its directory. */
async function restoreFrom(d: ForkDescriptor, fs: FsAdapter, seen: Set<string>): Promise<Restored> {
  const parentKey = conversationKey(d.parentSessionId, d.parentAgentId);
  if (seen.has(parentKey)) return { base: null, reason: `the descriptor chain loops through ${parentKey}` };
  seen.add(parentKey);
  const configDir = getCachedConfigDir();
  if (configDir === null) return { base: null, reason: "the config dir is not resolved" };
  const parentDir = sessionDirPath(configDir, d.parentSessionId, d.parentAgentId);
  const ancestor = await parentBaseOf(parentKey, parentDir, fs, seen);
  if (ancestor.kind === "none") return { base: null, reason: ancestor.reason };
  const parentBase = ancestor.base;
  const inMemory = servedInMemory(parentKey, d);
  const served = inMemory ?? (await servedFromDirectory(d, configDir, parentDir, parentBase, fs));
  if (served === null) {
    return { base: null, reason: `the parent ${parentKey} no longer serves the row ${d.parentLastUuid}` };
  }
  const base = restoredBaseFrom({
    descriptor: d,
    parentKey,
    parentDir,
    rows: served.rows,
    records: served.records,
    parentBase,
  });
  return { base, from: inMemory !== null ? "memory" : "directory" };
}

/** The parent's own base: none for a parent that is no fork, the
 *  registry's when it holds one, else restored from the parent's own
 *  descriptor (an ancestor that cannot be restored fails the chain). */
async function parentBaseOf(
  parentKey: string,
  parentDir: string,
  fs: FsAdapter,
  seen: Set<string>,
): Promise<{ kind: "base"; base: ForkBase | null } | { kind: "none"; reason: string }> {
  if (forks.has(parentKey)) return { kind: "base", base: await forkBaseFor(parentKey, { fs, dir: parentDir }) };
  const descriptor = await readForkDescriptor(fs, parentDir);
  if (descriptor === null) return { kind: "base", base: null };
  const restored = await restoreFrom(descriptor, fs, seen);
  if (restored.base === null) return { kind: "none", reason: `the parent's own base: ${restored.reason}` };
  return { kind: "base", base: restored.base };
}

interface ServedState {
  rows: readonly MirroredRow[];
  records: readonly LedgerRecord[];
}

/** The parent's served state from its memory — only when its context is
 *  loaded (a re-created mirror alone may still miss its earlier turns). */
function servedInMemory(parentKey: string, d: ForkDescriptor): ServedState | null {
  const storage = peekSessionStorage(parentKey);
  const shared = storage?.sharedPrepared;
  if (storage === undefined || shared === null || shared === undefined || shared.sessionId !== d.parentSessionId) {
    return null;
  }
  const prepared = shared.context;
  const rows = baseRowsOf(storage.mirror, (leafId) => prepared.branchThrough(leafId), d.parentLastUuid);
  if (rows === null) return null;
  return { rows, records: [...prepared.recordsRef.flushed, ...storage.ledger.liveRecords()] };
}

/** The parent's served state loaded from its directory through read-only
 *  writers (after any in-flight rewrite of it settled); a resident parent
 *  whose context is not loaded adds its unflushed rows and records. */
async function servedFromDirectory(
  d: ForkDescriptor,
  configDir: string,
  parentDir: string,
  parentBase: ForkBase | null,
  fs: FsAdapter,
): Promise<ServedState | null> {
  const resident = peekSessionStorage(conversationKey(d.parentSessionId, d.parentAgentId));
  await sessionLaneSettled(configDir, d.parentSessionId);
  await ledgerHealSettled(parentDir);
  const mirror = new MirrorWriter(fs, parentDir, RESTORE_PRODUCER);
  const ledger = new LedgerWriter(fs, parentDir, RESTORE_PRODUCER);
  const loaded = await loadStoreState(mirror, ledger, {
    sessionId: d.parentSessionId,
    fs,
    transcriptPath: null,
    ...(parentBase !== null
      ? {
          inherited: {
            rows: parentBase.rows,
            records: parentBase.records,
            partsDirOf: (record: LedgerRecord) => partsDirOf(parentBase, record),
          },
        }
      : {}),
  });
  if (resident !== undefined) {
    const live = resident.mirror;
    mirror.adoptRows(live.arrivalOrder().flatMap((uuid) => live.rowByUuid(uuid) ?? []));
  }
  const prepared = loaded.prepared;
  const rows = baseRowsOf(mirror, (leafId) => prepared.branchThrough(leafId), d.parentLastUuid);
  if (rows === null) return null;
  return { rows, records: [...prepared.recordsRef.flushed, ...(resident?.ledger.liveRecords() ?? [])] };
}

/**
 * The capture body's fork step for an agent loop's row, run BEFORE the row is
 * captured: a row arriving while the loop's detection runs waits for it; the
 * loop's FIRST row, when it is a fork spawn, starts the detection and waits
 * for its synchronous part. Any other first row starts a resumed fork's
 * restore off the capture path (no fork: one descriptor read, remembered).
 */
export async function forkStepForRow(
  key: string,
  sessionId: string,
  agentId: string,
  row: ClaudeRow,
  io: ForkRowIo,
): Promise<void> {
  const inFlight = gates.get(key);
  if (inFlight !== undefined) {
    await inFlight;
    return;
  }
  if (forks.has(key) || notForks.has(key)) return;
  const own = getCapture(key);
  if (own !== undefined && own.rowCache.size > 0) return; // a spawn mid-loop: this loop forks a child
  const forkStorage = getSessionStorage(key, sessionId, agentId);
  const spawn = forkSpawnOf(row);
  if (spawn === null) {
    void forkBaseFor(key, forkStorage).catch((err: unknown) => {
      log.warn(`fork: restore failed key=${key}: ${errDetail(err)}`);
    });
    return;
  }
  await detectFork(key, spawn.toolUseId, {
    candidates: () => parentCandidatesFor(sessionId, key),
    transcriptPath:
      io.sessionTranscriptPath === null ? null : forkTranscriptPath(io.sessionTranscriptPath, sessionId, agentId),
    readText: io.readText,
    after: io.after,
    cutBase: (point) => cutFromParent(point, sessionId, io),
    persist: (base) => writeForkDescriptor(forkStorage.fs, forkStorage.dir, base),
  });
  // The base rows enter the fork's mirror before its first row is captured:
  // that row's inferred parent is then the fork point — a durable edge in
  // the fork's own batch (the adopted rows are indexed, never flushed). Only
  // at the detecting row: a later turn's re-created mirror starts empty and
  // its first row bridges to the previous turn's rows once they are loaded.
  const inherited = forkRowsOf(forks.get(key));
  if (inherited !== null && forkStorage.mirror.rowByUuid(inherited.point) === undefined) {
    forkStorage.mirror.adoptRows(inherited.rows);
  }
}

/** The rows a fork's base inherits, as far as they are known (the ready
 *  base's, or a pending base's already-cut rows), with the fork point. */
function forkRowsOf(state: ForkState | undefined): { rows: readonly MirroredRow[]; point: string } | null {
  if (state?.status === "ready") return { rows: state.base.rows, point: state.point.parentLastUuid };
  if (state?.status === "pending" && state.rows !== null && state.point !== null) {
    return { rows: state.rows, point: state.point.parentLastUuid };
  }
  return null;
}

/** Drop one fork's registry entry (its pending re-reads stop at their next
 *  attempt). */
export function releaseFork(key: string): void {
  forks.delete(key);
  gates.delete(key);
  notForks.delete(key);
  restores.delete(key);
  wake(key);
}

/** Drop every fork's registry entry and every known fork point (session end). */
export function releaseAllForks(): void {
  familyPoints.clear();
  forks.clear();
  gates.clear();
  notForks.clear();
  restores.clear();
  for (const key of [...waiters.keys()]) wake(key);
}

/** Test-only: drop all registry state. */
export function _resetForks(): void {
  releaseAllForks();
}
