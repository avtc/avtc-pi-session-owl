// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import { log } from "../../core/src/log.js";
import { getCapture, residentCaptures } from "../capture/append-handler.js";
import type { ClaudeRow } from "../capture/grouper.js";
import { errDetail } from "../log/err-detail.js";
import { conversationKey } from "../state.js";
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
// fork's conversation key. Filled at the fork's first row; a base that cannot
// be resolved from the parent rows waits PENDING for the fork transcript's
// reference line (read again on the timer lane), then settles as detected or
// unavailable (the fork serves its own state only).

export type ForkState =
  | { status: "detected"; toolUseId: string; point: ForkPoint }
  | { status: "pending"; toolUseId: string }
  | { status: "unavailable"; toolUseId: string; reason: string };

export interface ForkDetectDeps {
  /** The parent candidates, re-read at every attempt (main first). */
  candidates(): ParentCandidate[];
  /** The fork transcript path (null when the session transcript is unknown). */
  transcriptPath: string | null;
  /** Read a file's text (a failed read rejects). */
  readText(path: string): Promise<string>;
  /** Run a callback later on the timer lane (off every hook budget). */
  after(ms: number, fn: () => void): void;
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

function settle(key: string, toolUseId: string, point: ForkPoint | null, reason: string): ForkState {
  const next: ForkState =
    point !== null ? { status: "detected", toolUseId, point } : { status: "unavailable", toolUseId, reason };
  forks.set(key, next);
  if (point === null) {
    log.info(`fork: base unavailable key=${key} — ${reason}; the fork serves its own state`);
    return next;
  }
  if (point.derivedUuid !== null && point.refUuid !== null && point.derivedUuid !== point.refUuid) {
    log.info(
      `fork: fork point mismatch key=${key} derived=${point.derivedUuid} ref=${point.refUuid} — ${
        point.basis === "ref" ? "the reference wins" : "the reference row is unknown to the parent; derived stands"
      }`,
    );
  }
  log.info(`fork: detected key=${key} ${describe(point)}`);
  return next;
}

function retryPending(key: string, pending: ForkState, deps: ForkDetectDeps, attempt: number): void {
  const toolUseId = pending.toolUseId;
  const delay = FORK_REF_RETRY_MS[attempt];
  if (delay === undefined) {
    settle(key, toolUseId, null, "the fork transcript's reference line never became readable");
    return;
  }
  deps.after(delay, () => {
    void (async () => {
      if (forks.get(key) !== pending) return; // released, re-detected or settled meanwhile
      const ref = await readRef(deps);
      if (forks.get(key) !== pending) return;
      const point = resolveForkPoint(deps.candidates(), toolUseId, ref);
      if (point !== null) settle(key, toolUseId, point, "");
      else if (ref !== null) settle(key, toolUseId, null, `the parent row ${ref.parentLastUuid} is not resident`);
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
  const pending: ForkState = { status: "pending", toolUseId };
  forks.set(key, pending);
  const run = (async (): Promise<ForkState> => {
    const ref = await readRef(deps);
    if (forks.get(key) !== pending) return forks.get(key) ?? pending; // released meanwhile
    const point = resolveForkPoint(deps.candidates(), toolUseId, ref);
    if (point !== null) return settle(key, toolUseId, point, "");
    if (ref !== null) return settle(key, toolUseId, null, `the parent row ${ref.parentLastUuid} is not resident`);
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
  await detectFork(key, spawn.toolUseId, {
    candidates: () => parentCandidatesFor(sessionId, key),
    transcriptPath:
      io.sessionTranscriptPath === null ? null : forkTranscriptPath(io.sessionTranscriptPath, sessionId, agentId),
    readText: io.readText,
    after: io.after,
  });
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
