// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { log } from "../../core/src/log.js";
import { getCapture, residentCaptures } from "../capture/append-handler.js";
import type { ClaudeRow } from "../capture/grouper.js";
import { errDetail } from "../log/err-detail.js";
import { loadStoreState } from "../start/backfill.js";
import { sessionLaneSettled } from "../start/compact-mirror.js";
import { ledgerHealSettled } from "../start/ledger-heal.js";
import { agentIdOfKey, conversationKey, getCachedConfigDir, sessionDirPath, sessionIdOfKey } from "../state.js";
import type { FsAdapter } from "../storage/fs-adapter.js";
import { foldLedger, type LedgerRecord, LedgerWriter } from "../storage/ledger.js";
import { batchNameParts, type MirroredRow, MirrorWriter } from "../storage/mirror.js";
import {
  getSessionStorage,
  loadedContextOf,
  peekSessionStorage,
  type SessionStorage,
} from "../storage/session-storage.js";
import {
  baseRowsOf,
  type ForkBase,
  type ForkDescriptor,
  forkBaseFrom,
  inheritedOf,
  readForkDescriptor,
  restoredBaseFrom,
  writeForkDescriptor,
} from "./base.js";
import {
  type ForkContextRef,
  type ForkPoint,
  forkSpawnOf,
  forkTranscriptPath,
  isConversationRow,
  opensWithoutForkRef,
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
  /** The fork's own store files: a descriptor already there wins over the
   *  detection — the base is restored from it, never cut again later. */
  files?: ForkStoreFiles;
}

/** The timer-lane re-reads of a PENDING fork's reference line. */
export const FORK_REF_RETRY_MS: readonly number[] = [250, 500, 1000, 2000, 4000];
/** The timer-lane re-writes of a descriptor whose write failed. */
export const DESCRIPTOR_WRITE_RETRY_MS: readonly number[] = [250, 1000, 4000];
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
/** Ready bases whose descriptor is not written yet (a failed write waits for
 *  its re-write): a resolution after the loop's release serves them — the
 *  directory does not define them yet. Until the session ends. */
const unwritten = new Map<string, ForkBase>();
/** The parent rows a PENDING fork's mirror took in ahead of its first row:
 *  they go again when the base turns out unavailable. */
const adoptedAhead = new Map<string, { mirror: MirrorWriter; uuids: readonly string[] }>();
/** A restore in flight per fork (concurrent callers share it). */
const restores = new Map<string, Promise<Restore>>();
/** Callers waiting for a fork's entry to change. */
const waiters = new Map<string, Array<() => void>>();
/** Per fork: how often its entry was released. A resolution a release
 *  overtakes answers nothing — the descriptor on disk still defines the
 *  base, so a caller that needs it resolves afresh. */
const releases = new Map<string, number>();
/** Bumped at session end: a resolution spanning it answers no base. */
let sessionEnds = 0;
const RELEASED = Symbol("released");
type Resolution = ForkBase | null | typeof RELEASED;
/** A restore that found a detection's entry once it had read the descriptor. */
const DETECTED = Symbol("detected");
type Restore = Resolution | typeof DETECTED;

interface Epoch {
  sessionEnds: number;
  releases: number;
}

function epochOf(key: string): Epoch {
  return { sessionEnds, releases: releases.get(key) ?? 0 };
}

/** How a resolution begun at `epoch` was overtaken: undefined when it was
 *  not, null (no base) when the session ended, RELEASED when the entry was
 *  released. */
function overtakenSince(key: string, epoch: Epoch): null | typeof RELEASED | undefined {
  if (sessionEnds !== epoch.sessionEnds) return null;
  if ((releases.get(key) ?? 0) !== epoch.releases) return RELEASED;
  return undefined;
}
/** Per session: each known fork's point (fork key → parentLastUuid). A point
 *  outlives its fork's handoff — the session's other conversations keep
 *  cutting their Observer gaps at it — and goes at session end. */
const familyPoints = new Map<string, Map<string, string>>();

function noteForkPoint(key: string, point: ForkPoint): void {
  const sessionId = sessionIdOfKey(key);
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

/** The loop's transcript opens with a line that is no fork reference. */
const NO_REF = Symbol("no-ref");

async function readRef(deps: ForkDetectDeps): Promise<ForkContextRef | null | typeof NO_REF> {
  const path = deps.transcriptPath;
  if (path === null) return null;
  let text: string;
  try {
    text = await deps.readText(path);
  } catch {
    return null; // not written yet, or moved — the parent rows answer alone
  }
  return parseForkContextRef(text) ?? (opensWithoutForkRef(text) ? NO_REF : null);
}

/** A reference the parent candidates can check (none for NO_REF). */
function refOf(read: ForkContextRef | null | typeof NO_REF): ForkContextRef | null {
  return read === NO_REF ? null : read;
}

/** Why a detection neither source answered ends now: a transcript opening
 *  without a fork reference never gets one (a loop's own later spawn of a
 *  fork, taken for its first row), a reference to a row no resident
 *  conversation holds stays unknown. Null while the reference may come. */
function settledWithoutPoint(read: ForkContextRef | null | typeof NO_REF): string | null {
  if (read === NO_REF) return "the loop's transcript opens with no fork reference";
  if (read !== null) return `the parent row ${read.parentLastUuid} is not resident`;
  return null;
}

function describe(point: ForkPoint): string {
  const parent = point.parentAgentId === null ? "main" : `agent=${point.parentAgentId}`;
  return `parent=${parent} parentLastUuid=${point.parentLastUuid} basis=${point.basis}`;
}

function unavailable(key: string, toolUseId: string | null, reason: string): ForkState {
  const next: ForkState = { status: "unavailable", toolUseId, reason };
  // the fork serves its own state only: the parent rows it took in go first
  const ahead = adoptedAhead.get(key);
  adoptedAhead.delete(key);
  ahead?.mirror.forgetAdopted(ahead.uuids);
  setState(key, next);
  log.info(`fork: base unavailable key=${key} — ${reason}; the fork serves its own state`);
  return next;
}

function ready(key: string, toolUseId: string, point: ForkPoint, base: ForkBase, deps: ForkDetectDeps): ForkState {
  const next: ForkState = { status: "ready", toolUseId, point, base };
  adoptedAhead.delete(key);
  setState(key, next);
  log.info(`fork: base ready key=${key} rows=${base.rows.length} records=${base.records.length}`);
  unwritten.set(key, base);
  persistDescriptor(key, base, deps, sessionEnds, FIRST_RETRY);
  return next;
}

/** Write a ready base's descriptor; a failed write is made again on the
 *  timer lane (a handoff meanwhile changes nothing — a resumed loop needs
 *  it), until the session ends or the re-writes run out. */
function persistDescriptor(key: string, base: ForkBase, deps: ForkDetectDeps, session: number, attempt: number): void {
  if (sessionEnds !== session) return;
  const written = (): void => {
    if (unwritten.get(key) === base) unwritten.delete(key);
  };
  void deps.persist(base).then(written, (err: unknown) => {
    const delay = DESCRIPTOR_WRITE_RETRY_MS[attempt];
    if (delay === undefined || sessionEnds !== session) {
      log.warn(`fork: base descriptor write failed key=${key}: ${errDetail(err)}`);
      return;
    }
    log.info(`fork: base descriptor write failed key=${key} (${errDetail(err)}) — written again in ${delay} ms`);
    deps.after(delay, () => persistDescriptor(key, base, deps, session, attempt + 1));
  });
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
      const read = await readRef(deps);
      if (forks.get(key) !== pending) return;
      const point = resolveForkPoint(deps.candidates(), toolUseId, refOf(read));
      const ended = point === null ? settledWithoutPoint(read) : null;
      if (point !== null) settle(key, toolUseId, point, deps);
      else if (ended !== null) unavailable(key, toolUseId, ended);
      else retryPending(key, toolUseId, pending, deps, attempt + 1);
    })().catch((err: unknown) => {
      if (forks.get(key) === pending) unavailable(key, toolUseId, `the detection failed: ${errDetail(err)}`);
    });
  });
}

/** Whether a loop's directory holds a fork descriptor (one present but
 *  unreadable counts: the restore reads it again). */
async function holdsDescriptor(files: ForkStoreFiles): Promise<boolean> {
  try {
    return (await readForkDescriptor(files.fs, files.dir)) !== null;
  } catch {
    return true;
  }
}

/** Whether a loop's directory holds turns of its own (mirror batches): its
 *  first row was taken long ago — a spawn row now opens a later turn. */
async function hadTurns(files: ForkStoreFiles): Promise<boolean> {
  try {
    return (await files.fs.listDir(files.dir)).some((name) => batchNameParts(name) !== null);
  } catch {
    return false;
  }
}

/** Whether a spawn row is no fork's first row: the loop's base is known (a
 *  descriptor written, or one still to be written), or the loop had turns. */
async function isLaterRow(key: string, files: ForkStoreFiles): Promise<boolean> {
  return unwritten.has(key) || (await holdsDescriptor(files)) || (await hadTurns(files));
}

/** How long a known fork's row waits for its base's restore (the row then
 *  bridges to the fork point); a slower restore goes on behind it, and the
 *  loop's loads wait for it as for any restore. */
const KNOWN_RESTORE_WAIT_MS = 1000;

/** A spawn row that opens a later turn of the loop (its first row was
 *  taken before — the row arrived again after the handoff, or the loop spawns
 *  a fork of its own): its base is resolved as a resumed loop's, from its
 *  descriptor — a cut now would take in what the parent did since. A release
 *  overtaking the resolution ends it. */
async function restoreKnown(
  key: string,
  pending: ForkState,
  files: ForkStoreFiles,
  after: ForkDetectDeps["after"],
): Promise<ForkState> {
  log.info(`fork: key=${key} is past its first row — its base is resolved as a resumed loop's`);
  forks.delete(key);
  const restoring = resolveOnce(key, files).then(
    () => undefined,
    (err: unknown) => {
      log.warn(`fork: restore failed key=${key}: ${errDetail(err)}`);
    },
  );
  wake(key);
  await new Promise<void>((resolve) => {
    after(KNOWN_RESTORE_WAIT_MS, resolve);
    void restoring.then(resolve);
  });
  return forks.get(key) ?? pending;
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
    try {
      if (deps.files !== undefined && (await isLaterRow(key, deps.files))) {
        if (forks.get(key) !== pending) return forks.get(key) ?? pending;
        return await restoreKnown(key, pending, deps.files, deps.after);
      }
      const read = await readRef(deps);
      if (forks.get(key) !== pending) return forks.get(key) ?? pending; // released meanwhile
      const point = resolveForkPoint(deps.candidates(), toolUseId, refOf(read));
      if (point !== null) return settle(key, toolUseId, point, deps);
      const ended = settledWithoutPoint(read);
      if (ended !== null) return unavailable(key, toolUseId, ended);
      log.info(`fork: base pending key=${key} toolUseId=${toolUseId} — waiting for the fork transcript's reference`);
      retryPending(key, toolUseId, pending, deps, FIRST_RETRY);
      return pending;
    } catch (err) {
      // a detection that throws settles as no base: a PENDING entry would
      // hold the fork's capture and triggers until its handoff
      if (forks.get(key) !== pending) return forks.get(key) ?? pending;
      return unavailable(key, toolUseId, `the detection failed: ${errDetail(err)}`);
    }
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
    const agentId = agentIdOfKey(cap.key);
    if (cap.key === forkKey || agentId === null || sessionIdOfKey(cap.key) !== sessionId) continue;
    candidates.push({ key: cap.key, agentId, source: cap.mirror });
  }
  return candidates;
}

/** The platform reads a fork's first-row detection needs. */
export interface ForkRowIo {
  /** The session transcript path as it stands now (null when unknown — it
   *  moves when the session enters a worktree). */
  sessionTranscriptPath(): string | null;
  readText(path: string): Promise<string>;
  after(ms: number, fn: () => void): void;
  now(): number;
}

/**
 * Cut a resident parent's state at a fork point: its served rows at once;
 * its records at once when its prepared context is loaded, else read on the
 * timer lane — the live writer's mark is taken now, so the later read cannot
 * let the parent's post-fork records in. The main conversation's resident
 * rows are complete (its records are folded from its directory); a parent
 * subagent's re-created mirror may still miss its earlier turns, so its
 * served state is read from its directory the way a restore reads it (the
 * rows at hand only place the fork's first row). A parent subagent whose own
 * base is not settled yet (still PENDING, a restore that failed, or a
 * descriptor still being read) has it resolved first — the fork waits for
 * it.
 */
function cutFromParent(point: ForkPoint, sessionId: string, io: ForkRowIo): BaseCut {
  const storage = peekSessionStorage(point.parentKey);
  if (storage === undefined) return { kind: "none", reason: `the parent ${point.parentKey} holds no storage` };
  const parentState = forks.get(point.parentKey);
  const parentUnknown =
    point.parentAgentId !== null &&
    (parentState === undefined || parentState.status === "pending") &&
    !notForks.has(point.parentKey);
  const knownBase = parentState?.status === "ready" ? parentState.base : null;
  const live = { producerId: storage.ledger.producerId, lastSeq: storage.ledger.lastSeq };
  const createdAt = io.now();
  const assemble = (served: ServedState, parentBase: ForkBase | null): ForkBase =>
    forkBaseFrom({
      point,
      parentSessionId: sessionId,
      parentDir: storage.dir,
      rows: served.rows,
      arrival: served.arrival,
      ownRecords: served.records,
      live,
      parentBase,
      createdAt,
    });
  if (!parentUnknown) {
    const now = servedNow(storage, sessionId, point.parentLastUuid);
    if (now === null) return { kind: "none", reason: `the parent does not serve the row ${point.parentLastUuid}` };
    if (now !== undefined) return { kind: "ready", base: assemble(now, knownBase) };
  }
  const rows = baseRowsOf(storage.mirror, null, point.parentLastUuid);
  if (rows === null) return { kind: "none", reason: `the parent does not serve the row ${point.parentLastUuid}` };
  const configDir = getCachedConfigDir();
  if (configDir === null) return { kind: "none", reason: "the config dir is not resolved" };
  // a read the session's end overtakes answers nothing (and resolves no
  // ancestor of an ended session again)
  const session = sessionEnds;
  const read = async (): Promise<ForkBase | null> => {
    if (sessionEnds !== session) return null;
    if (point.parentAgentId !== null) {
      const parentBase = parentUnknown ? await forkBaseFor(point.parentKey, storage) : knownBase;
      if (sessionEnds !== session) return null;
      const served = await servedFromDirectory(
        { parentSessionId: sessionId, parentAgentId: point.parentAgentId, parentLastUuid: point.parentLastUuid },
        configDir,
        storage.dir,
        parentBase,
        storage.fs,
      );
      return served === null ? null : assemble(served, parentBase);
    }
    await sessionLaneSettled(configDir, sessionId);
    await ledgerHealSettled(storage.dir);
    const fold = await foldLedger(storage.fs, storage.dir);
    return assemble(
      {
        rows,
        records: [...fold.records, ...storage.ledger.liveRecords()],
        arrival: storage.mirror.arrivalOrder(),
      },
      knownBase,
    );
  };
  const base = new Promise<ForkBase | null>((resolve, reject) => {
    io.after(0, () => {
      read().then(resolve, reject);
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
 * Null for a loop that is no fork or whose base is unavailable. A release
 * while the base resolves never answers "no base" — the base is resolved
 * afresh (its descriptor still defines it). A failed read rejects and leaves
 * no answer behind: the next resolution reads again.
 */
export async function forkBaseFor(key: string, files: ForkStoreFiles): Promise<ForkBase | null> {
  for (;;) {
    const resolved = await resolveOnce(key, files);
    if (resolved !== RELEASED) return resolved;
  }
}

/** Start a loop's base resolution ahead of its first load (a resumed fork's
 *  first row). Unlike a load's resolution, a release overtaking it ends it —
 *  the loop that left needs no base. */
export function prefetchForkBase(key: string, files: ForkStoreFiles): void {
  void resolveOnce(key, files).catch((err: unknown) => {
    log.warn(`fork: restore failed key=${key}: ${errDetail(err)}`);
  });
}

/** One resolution of a loop's base (RELEASED when a release overtook it). A
 *  detection that lands while a restore reads the descriptor is resolved
 *  against once the restore has let go — never from inside it (a resolution
 *  that joined the restore it runs in would wait on itself). */
async function resolveOnce(key: string, files: ForkStoreFiles): Promise<Resolution> {
  const epoch = epochOf(key);
  for (;;) {
    let state = forks.get(key);
    while (state?.status === "pending") {
      await changeOf(key);
      const overtaken = overtakenSince(key, epoch);
      if (overtaken !== undefined) return overtaken;
      state = forks.get(key);
    }
    if (state?.status === "ready") return state.base;
    if (state?.status === "unavailable" || notForks.has(key)) return null;
    let run = restores.get(key);
    if (run === undefined) {
      const started = restore(key, files, epoch);
      const forget = (): void => {
        if (restores.get(key) === started) restores.delete(key);
      };
      started.then(forget, forget);
      restores.set(key, started);
      run = started;
    }
    const resolved = await run;
    if (resolved === RELEASED) return RELEASED;
    const overtaken = overtakenSince(key, epoch);
    if (overtaken !== undefined) return overtaken;
    if (resolved !== DETECTED) return resolved;
  }
}

type Restored = { base: ForkBase; from: "memory" | "directory" } | { base: null; reason: string };

/** The fork point a descriptor records. */
function pointOfDescriptor(descriptor: ForkDescriptor): ForkPoint {
  return {
    parentKey: conversationKey(descriptor.parentSessionId, descriptor.parentAgentId),
    parentAgentId: descriptor.parentAgentId,
    parentLastUuid: descriptor.parentLastUuid,
    basis: "descriptor",
    derivedUuid: null,
    refUuid: null,
  };
}

/** Read a loop's descriptor; a fork's base is then restored (PENDING
 *  meanwhile), a loop without one is remembered as no fork. A release
 *  meanwhile installs nothing; a failed read drops the PENDING entry. */
async function restore(key: string, files: ForkStoreFiles, epoch: Epoch): Promise<Restore> {
  const kept = unwritten.get(key);
  if (kept !== undefined) {
    // the descriptor is still to be written: the base the detection cut
    const point: ForkPoint = {
      parentKey: kept.parentKey,
      parentAgentId: kept.parentAgentId,
      parentLastUuid: kept.parentLastUuid,
      basis: "descriptor",
      derivedUuid: null,
      refUuid: null,
    };
    setState(key, { status: "ready", toolUseId: null, point, base: kept });
    return kept;
  }
  const descriptor = await readForkDescriptor(files.fs, files.dir);
  const overtaken = overtakenSince(key, epoch);
  if (overtaken !== undefined) return overtaken;
  if (forks.has(key)) return DETECTED; // the caller resolves against the detection
  if (descriptor === null) {
    notForks.add(key);
    return null;
  }
  const point = pointOfDescriptor(descriptor);
  const pending: ForkState = { status: "pending", toolUseId: null, point, rows: null };
  setState(key, pending);
  noteForkPoint(key, point);
  log.info(`fork: restoring key=${key} ${describe(point)}`);
  let restored: Restored;
  try {
    restored = await restoreFrom(descriptor, files.fs, new Set([key]));
  } catch (err) {
    // a failed read is no answer: the entry goes, the next resolution reads
    // again (a baseless load of a fork would mint ids over its base's)
    if (forks.get(key) === pending) {
      forks.delete(key);
      wake(key);
    }
    throw err;
  }
  if (forks.get(key) !== pending) return overtakenSince(key, epoch) ?? RELEASED;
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
    arrival: served.arrival,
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
  noteForkPoint(parentKey, pointOfDescriptor(descriptor)); // the family's points up the chain
  const restored = await restoreFrom(descriptor, fs, seen);
  if (restored.base === null) return { kind: "none", reason: `the parent's own base: ${restored.reason}` };
  return { kind: "base", base: restored.base };
}

interface ServedState {
  rows: readonly MirroredRow[];
  records: readonly LedgerRecord[];
  /** The row arrival order the records are placed by. */
  arrival: readonly string[];
}

/** A resident conversation's served state through a row, from its memory:
 *  undefined when its context is not loaded (a re-created mirror alone may
 *  still miss its earlier turns), null when it does not serve the row. */
function servedNow(storage: SessionStorage, sessionId: string, parentLastUuid: string): ServedState | null | undefined {
  const prepared = loadedContextOf(storage, sessionId);
  if (prepared === null) return undefined;
  const rows = baseRowsOf(storage.mirror, (leafId) => prepared.branchThrough(leafId), parentLastUuid);
  if (rows === null) return null;
  return {
    rows,
    records: [...prepared.recordsRef.flushed, ...storage.ledger.liveRecords()],
    arrival: prepared.arrivalOrder(),
  };
}

/** The parent's served state from its memory — only when its context is
 *  loaded and serves the fork point. */
function servedInMemory(parentKey: string, d: ForkDescriptor): ServedState | null {
  const storage = peekSessionStorage(parentKey);
  return storage === undefined ? null : (servedNow(storage, d.parentSessionId, d.parentLastUuid) ?? null);
}

/** Where a parent serves a fork from: its conversation and the fork point. */
type ParentAt = Pick<ForkDescriptor, "parentSessionId" | "parentAgentId" | "parentLastUuid">;

/** The parent's served state loaded from its directory; a read that finds no
 *  fork point or fails is taken once more — a store rewrite may have started
 *  under it (a reader waits for an in-flight rewrite, never holds one off). */
async function servedFromDirectory(
  at: ParentAt,
  configDir: string,
  parentDir: string,
  parentBase: ForkBase | null,
  fs: FsAdapter,
): Promise<ServedState | null> {
  try {
    const served = await readServed(at, configDir, parentDir, parentBase, fs);
    if (served !== null) return served;
    log.info(`fork: ${parentDir} serves no row ${at.parentLastUuid} — reading once more`);
  } catch (err) {
    log.info(`fork: reading ${parentDir} failed (${errDetail(err)}) — reading once more`);
  }
  return await readServed(at, configDir, parentDir, parentBase, fs);
}

/** One read of a parent's served state from its directory through read-only
 *  writers (after any in-flight rewrite of it settled); a resident parent
 *  whose context is not loaded adds its unflushed rows and records. */
async function readServed(
  at: ParentAt,
  configDir: string,
  parentDir: string,
  parentBase: ForkBase | null,
  fs: FsAdapter,
): Promise<ServedState | null> {
  const resident = peekSessionStorage(conversationKey(at.parentSessionId, at.parentAgentId));
  await sessionLaneSettled(configDir, at.parentSessionId);
  await ledgerHealSettled(parentDir);
  const mirror = new MirrorWriter(fs, parentDir, RESTORE_PRODUCER);
  const ledger = new LedgerWriter(fs, parentDir, RESTORE_PRODUCER);
  const loaded = await loadStoreState(mirror, ledger, {
    sessionId: at.parentSessionId,
    fs,
    transcriptPath: null,
    ...(parentBase !== null ? { inherited: inheritedOf(parentBase) } : {}),
  });
  if (resident !== undefined) {
    const live = resident.mirror;
    mirror.adoptRows(live.arrivalOrder().flatMap((uuid) => live.rowByUuid(uuid) ?? []));
  }
  const prepared = loaded.prepared;
  const rows = baseRowsOf(mirror, (leafId) => prepared.branchThrough(leafId), at.parentLastUuid);
  if (rows === null) return null;
  return {
    rows,
    records: [...prepared.recordsRef.flushed, ...(resident?.ledger.liveRecords() ?? [])],
    arrival: prepared.arrivalOrder(),
  };
}

/** Whether a loop's capture already holds a turn of its conversation. */
function conversationBegun(key: string): boolean {
  const own = getCapture(key);
  if (own === undefined) return false;
  for (const cached of own.rowCache.values()) {
    if (isConversationRow(cached)) return true;
  }
  return false;
}

/**
 * The capture body's fork step for an agent loop's row, run BEFORE the row is
 * captured: a row arriving while the loop's detection runs waits for it; the
 * loop's FIRST conversation row (rows around the conversation — attachments,
 * hook context — decide nothing), when it is a fork spawn, starts the
 * detection and waits for its synchronous part. Any other first conversation
 * row starts a resumed fork's restore off the capture path (no fork: one
 * descriptor read, remembered).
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
  if (forks.has(key) || !isConversationRow(row)) return;
  if (conversationBegun(key)) return; // a spawn mid-loop: this loop forks a child
  const forkStorage = getSessionStorage(key, sessionId, agentId);
  const spawn = forkSpawnOf(row);
  if (spawn === null) {
    if (!notForks.has(key)) prefetchForkBase(key, forkStorage);
    return;
  }
  // the loop's first conversation row is a fork spawn: a descriptor read
  // that answered "no fork" before it (a pin ahead of the row) is overruled
  notForks.delete(key);
  await detectFork(key, spawn.toolUseId, {
    candidates: () => parentCandidatesFor(sessionId, key),
    // read at every attempt: the session's transcript may move meanwhile
    get transcriptPath() {
      const session = io.sessionTranscriptPath();
      return session === null ? null : forkTranscriptPath(session, sessionId, agentId);
    },
    readText: io.readText,
    after: io.after,
    cutBase: (point) => cutFromParent(point, sessionId, io),
    persist: (base) => writeForkDescriptor(forkStorage.fs, forkStorage.dir, base),
    files: forkStorage,
  });
  // The base rows enter the fork's mirror before its first row is captured:
  // that row's inferred parent is then the fork point — a durable edge in
  // the fork's own batch (the adopted rows are indexed, never flushed). Only
  // at the detecting row: a later turn's re-created mirror starts empty and
  // its first row bridges to the previous turn's rows once they are loaded.
  const state = forks.get(key);
  const inherited = forkRowsOf(state);
  if (inherited !== null && forkStorage.mirror.rowByUuid(inherited.point) === undefined) {
    forkStorage.mirror.adoptRows(inherited.rows);
    // a base still being cut may yet turn out unavailable
    if (state?.status === "pending") {
      adoptedAhead.set(key, { mirror: forkStorage.mirror, uuids: inherited.rows.map((r) => r.uuid) });
    }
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
  releases.set(key, (releases.get(key) ?? 0) + 1);
  forks.delete(key);
  gates.delete(key);
  notForks.delete(key);
  restores.delete(key);
  // a base still being cut is no answer any more: the parent rows its first
  // row placed ahead go with it (the loop serves its own rows)
  const ahead = adoptedAhead.get(key);
  adoptedAhead.delete(key);
  ahead?.mirror.forgetAdopted(ahead.uuids);
  wake(key);
}

/** Drop every fork's registry entry and every known fork point (session end). */
export function releaseAllForks(): void {
  sessionEnds += 1;
  releases.clear();
  familyPoints.clear();
  forks.clear();
  gates.clear();
  notForks.clear();
  restores.clear();
  adoptedAhead.clear();
  unwritten.clear();
  for (const key of [...waiters.keys()]) wake(key);
}

/** Test-only: drop all registry state. */
export function _resetForks(): void {
  releaseAllForks();
}
