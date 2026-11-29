// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { log } from "../../core/src/log.js";
import { getCapture, residentCaptures } from "../capture/append-handler.js";
import type { ClaudeRow } from "../capture/grouper.js";
import { errDetail } from "../log/err-detail.js";
import { conversationKey } from "../state.js";
import { foldLedger, type LedgerRecord } from "../storage/ledger.js";
import type { MirroredRow } from "../storage/mirror.js";
import { getSessionStorage, peekSessionStorage } from "../storage/session-storage.js";
import { baseRowsOf, type ForkBase, forkBaseFrom, writeForkDescriptor } from "./base.js";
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
// session end.

export type ForkState =
  | { status: "ready"; toolUseId: string; point: ForkPoint; base: ForkBase }
  | { status: "pending"; toolUseId: string; point: ForkPoint | null; rows: readonly MirroredRow[] | null }
  | { status: "unavailable"; toolUseId: string; reason: string };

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

const forks = new Map<string, ForkState>();
/** A fork's first-row detection in flight: its later rows wait for it, so
 *  the base lands before any of them is captured. */
const gates = new Map<string, Promise<void>>();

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

function unavailable(key: string, toolUseId: string, reason: string): ForkState {
  const next: ForkState = { status: "unavailable", toolUseId, reason };
  forks.set(key, next);
  log.info(`fork: base unavailable key=${key} — ${reason}; the fork serves its own state`);
  return next;
}

function ready(key: string, toolUseId: string, point: ForkPoint, base: ForkBase, deps: ForkDetectDeps): ForkState {
  const next: ForkState = { status: "ready", toolUseId, point, base };
  forks.set(key, next);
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
  const cut = deps.cutBase(point);
  if (cut.kind === "none") return unavailable(key, toolUseId, cut.reason);
  if (cut.kind === "ready") return ready(key, toolUseId, point, cut.base, deps);
  const pending: ForkState = { status: "pending", toolUseId, point, rows: cut.rows };
  forks.set(key, pending);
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

function retryPending(key: string, pending: ForkState, deps: ForkDetectDeps, attempt: number): void {
  const toolUseId = pending.toolUseId;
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
      else retryPending(key, pending, deps, attempt + 1);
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
  forks.set(key, pending);
  const run = (async (): Promise<ForkState> => {
    const ref = await readRef(deps);
    if (forks.get(key) !== pending) return forks.get(key) ?? pending; // released meanwhile
    const point = resolveForkPoint(deps.candidates(), toolUseId, ref);
    if (point !== null) return settle(key, toolUseId, point, deps);
    if (ref !== null) return unavailable(key, toolUseId, `the parent row ${ref.parentLastUuid} is not resident`);
    log.info(`fork: base pending key=${key} toolUseId=${toolUseId} — waiting for the fork transcript's reference`);
    retryPending(key, pending, deps, 0);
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

/**
 * The capture body's fork step for an agent loop's row, run BEFORE the row is
 * captured: a row arriving while the loop's detection runs waits for it; the
 * loop's FIRST row, when it is a fork spawn, starts the detection and waits
 * for its synchronous part. Any other row passes straight through.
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
  if (forks.has(key)) return;
  const spawn = forkSpawnOf(row);
  if (spawn === null) return;
  const own = getCapture(key);
  if (own !== undefined && own.rowCache.size > 0) return; // a spawn mid-loop: this loop forks a child
  const forkStorage = getSessionStorage(key, sessionId, agentId);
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
}

/** Drop every fork's registry entry (session end). */
export function releaseAllForks(): void {
  forks.clear();
  gates.clear();
}

/** Test-only: drop all registry state. */
export function _resetForks(): void {
  releaseAllForks();
}
