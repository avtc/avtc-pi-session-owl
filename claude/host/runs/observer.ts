// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The Observer run — HOST PORT of src/observer/run.ts (the pi file
// value-imports lifecycle/notify/runtime-model, so it is not vendored). The
// orchestration is pi's verbatim with the port's engine seams:
//
//   - one shim runStage per chunk (the stage engine owns the loop; the
//     relay enforces abort/timeout/caps/no-progress — the run's
//     stopAfterTurn counterpart rides the noProgressTurns knob; a fatal
//     duplicate re-send aborts the pass through the same relay flag,
//     reason "duplicate");
//   - the `record_observations` tool is a REGISTERED engine tool whose
//     per-chunk body (allowedIds closure) binds at spawn via onSpawn —
//     the validation/ack semantics are pi's execute verbatim;
//   - pi's resolveStageModelOrNotify pre-check has no engine counterpart
//     (spawn-time model resolution is engine-owned): an unavailable model
//     surfaces at spawn as the engine-failure throw — the caller's
//     skip-and-notify path;
//   - pi's per-call dump files become the per-run dump buffer sections
//     (the dump-ring persistence layer consumes it).
//
// Persistence granularity is pi's: ONE observation entry + ONE graph-delta
// batch per completed chunk, persisted immediately after the chunk's run
// succeeds (per-chunk durability). A 0-record chunk persists an EMPTY-VERDICT
// entry covering its range; an aborted chunk persists ZERO records (the abort
// carries no verdict — the range stays unobserved). The live `enabled` switch
// is the caller-injected isEnabled (re-read after every block). A stretch the
// conversation shares with its session family first imports the whole
// observation entries a family member already persisted there — no model
// call, persisted exactly as an observed chunk's entry. Two members never
// observe one shared stretch at once: a run claims the stretch's entries while
// it observes them, and a member reaching claimed entries waits for the
// release, then imports what the claimant persisted.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionOwlConfig } from "../../core/src/config/schema.js";
import {
  buildChunks,
  type ChunkOptions,
  type RenderedChunk,
  renderGroups,
  renderStageInputMessages,
} from "../../core/src/format/chunk.js";
import { toStoredTimestamp } from "../../core/src/format/render.js";
import {
  applyCreateNode,
  applyRecordObservation,
  assertGraphStructure,
  type GraphDelta,
} from "../../core/src/graph/mutations.js";
import { log } from "../../core/src/log.js";
import { OBSERVER_SYSTEM } from "../../core/src/prompts/observer.js";
import { makeLedgerHook, persistLedger } from "../../core/src/runtime/ledger-hook.js";
import { encodeObservation, type ObservationEntry } from "../../core/src/store/codecs.js";
import type { StoreContext } from "../../core/src/store/graph-store.js";
import {
  IMPORTANCE_VALUES,
  type Importance,
  makeObservation,
  type NodeId,
  nowStoredTimestamp,
  type ObsId,
} from "../../core/src/types.js";
import { type EngineStageRunInput, runStage, type StageRunResultLike } from "../../shims/pi-agent-core/index.js";
import { THINKING_ROW_LEAD } from "../compaction/thinking.js";
import { type CoreHandle, type Resolver as EntryResolver, reassertCore } from "../core-instances.js";
import {
  appendDump,
  appendHeaderDurable,
  appendRunParts,
  EMPTY_ARCHIVE,
  flushRunDump,
  openStageDump,
  partsFromArchive,
  type StageDumpLocation,
  stageDumpHeader,
} from "../dumps/module.js";
import { type FamilyClaims, settledOrAborted } from "../fork/claims.js";
import { type FamilyObservations, NO_FAMILY_OBSERVATIONS, type PlannedImport, planImports } from "../fork/reuse.js";
import { endsAtFork, segmentsAfter } from "../fork/segments.js";
import { errDetail, sayError } from "../log/err-detail.js";
import { recordDumpSection } from "../stage/dumps.js";
import {
  abortRun,
  enableStageDumpArchive,
  getStageRun,
  noteAccepted,
  takeStageDump,
  takeStageFatalModelError,
} from "../stage/runs.js";
import { bindAgentTools, STAGE_TOOL_SPECS, unbindAgentTools } from "../stage/tools.js";
import { lookupModelRates } from "../usage/inputs.js";
import {
  isContextLimitClass,
  isTimeoutClass,
  loggerNotify,
  ModelUnavailableError,
  runsLog,
  type StageCore,
  type StageNotify,
  type StageWidget,
} from "./seams.js";
import { StageTimeoutError } from "./stage-errors.js";

// --- named constants (no bare literals at call sites) ----------------------

const RECORD_OBS_TOOL = "record_observations";
const OBSERVE_STAGE = "observer" as const;
const WIDGET_STAGE = "observe" as const;
/** Consecutive no-progress steps (no accepted records) allowed before the
 *  relay trips the run's abort (pi's OBSERVER_NO_PROGRESS_TURNS = 5). */
const OBSERVER_NO_PROGRESS_TURNS = 5;
const NO_SOURCE_ENTRY: SessionEntry | undefined = undefined;
const EMPTY_GAP = 0;
const NONE = 0;
/** No fork point follows any gap entry: the gap chunks whole. */
const NO_SPLIT: ReadonlySet<string> = new Set();
const EMPTY_RECORDS = 0;

/** A captured observation (validated; before id/timestamp/wrap assignment). */
interface RecordObservation {
  readonly summary: string;
  readonly importance: Importance;
  readonly sourceEntryIds: string[];
}

/** At least one Unicode letter or digit anywhere in the summary. */
const SUBSTANTIVE_SUMMARY_TEST = /\p{L}|\p{N}/u;

/** A summary must carry at least one letter or digit to be substantive. */
function isSubstantiveSummary(summary: string): boolean {
  return SUBSTANTIVE_SUMMARY_TEST.test(summary);
}

// --- duplicate re-send protection -------------------------------------------

/** Prior submissions of a key seen once: the re-send (attempt 2) is rejected
 *  with an explanatory line — the model is told it already sent this. */
const DUPLICATE_RESEND_WARN = 1;
/** Prior submissions seen twice: a re-send AFTER the duplicate rejection
 *  (attempt 3+) aborts the chunk — a pass that cannot stop re-sending is not
 *  a verdict (pi's duplicate-abort rule). */
const DUPLICATE_RESEND_FATAL = 2;
/** The relay abort reason a fatal duplicate re-send sets (pi's stopAfterTurn
 *  counterpart): the flag ends the pass at the next step boundary. */
const DUPLICATE_ABORT_REASON = "duplicate";

/** The duplicate key: whitespace-collapsed summary + sorted resolved source
 *  ids (citation order must not distinguish a re-send; importance is
 *  deliberately NOT part of it — a re-send with a tweaked importance is the
 *  same observation re-sent). */
function duplicateKey(summary: string, resolvedIds: readonly string[]): string {
  return `${summary.replace(/\s+/g, " ").trim()}\u0000${[...resolvedIds].sort().join(",")}`;
}

// --- the per-chunk record tool body ----------------------------------------

/** The per-chunk record-tool state the run module reads after the pass:
 *  `attempted` feeds the all-bad-chunk notify; `duplicateAbort` (a re-send
 *  after the duplicate rejection) voids the pass — nothing persists. */
interface RecordToolState {
  attempted: number;
  duplicateAbort: boolean;
}

/** The port of pi's makeRecordObservationsTool execute body: per-record
 *  validation against the chunk's allowed-id set (a foreign id or a
 *  non-substantive summary rejects THAT record only; a chunk short resolves
 *  through the id map and persists the stored id), a record identical to one
 *  already submitted this chunk (whitespace-collapsed summary + same source
 *  ids) is rejected as a duplicate — a re-send AFTER that rejection flags
 *  `duplicateAbort` (the run module voids the pass), the pure-state ack, and
 *  the accepted-count feed the relay's no-progress rule reads. */
function makeRecordExecutor(
  allowedIds: ReadonlySet<string>,
  idMap: ReadonlyMap<string, string> | undefined,
  agentId: string,
  records: RecordObservation[],
  state: RecordToolState,
): (e: Record<string, unknown>) => Promise<{ result: unknown } | { deny: string }> {
  // duplicate ledger: prior submissions per key (whitespace-collapsed
  // summary + sorted ids). Foreign-id/non-substantive/schema rejects never
  // register — their own failure line already explains them, and a model
  // fixing a cited id must not trip the duplicate path.
  const seenAttempts = new Map<string, number>();
  return async (e) => {
    const observations = (e.observations as unknown[] | undefined) ?? [];
    const acceptedIndexes: number[] = [];
    const failures: string[] = [];
    observations.forEach((raw0, index) => {
      const raw = raw0 as { summary?: unknown; importance?: unknown; sourceEntryIds?: unknown };
      state.attempted += 1;
      const summary = typeof raw.summary === "string" ? raw.summary : "";
      // schema failures reject (pi's TypeBox gate rejects before execute;
      // the engine's registered JSON schema is the outer guard — this is the
      // inner one, and it must REJECT, never invent defaults)
      if (typeof raw.importance !== "string" || !IMPORTANCE_VALUES.includes(raw.importance as Importance)) {
        failures.push(`#${index + 1}: importance must be one of crit/high/med/low`);
        return;
      }
      if (
        !Array.isArray(raw.sourceEntryIds) ||
        raw.sourceEntryIds.length === 0 ||
        raw.sourceEntryIds.some((id) => typeof id !== "string")
      ) {
        failures.push(`#${index + 1}: sourceEntryIds must be a non-empty array of entry ids`);
        return;
      }
      const citedIds = raw.sourceEntryIds as string[];
      // accept-both: a chunk short resolves through the map to its stored id;
      // an exact stored id passes through unchanged. The failure names the
      // positional item AND every exact wrong cite.
      const badCites: string[] = [];
      const sourceEntryIds = citedIds.map((srcId) => {
        const real = idMap?.get(srcId) ?? srcId;
        if (!allowedIds.has(real) && !badCites.includes(srcId)) badCites.push(srcId);
        return real;
      });
      if (badCites.length > 0) {
        const kind = badCites.length === 1 ? "id" : "ids";
        failures.push(`#${index + 1}: source ${kind} ${badCites.join(", ")} not in this chunk`);
        return;
      }
      if (!isSubstantiveSummary(summary)) {
        failures.push(`#${index + 1}: non-substantive summary`);
        return;
      }
      // duplicate re-send protection (pi's seenAttempts ledger): identical
      // (normalized) summary over the same source ids. Attempt 2 is rejected
      // with the reason; attempt 3+ (a re-send AFTER that rejection) aborts
      // the chunk.
      const key = duplicateKey(summary, sourceEntryIds);
      const priorAttempts = seenAttempts.get(key) ?? 0;
      if (priorAttempts >= DUPLICATE_RESEND_FATAL) {
        failures.push(`#${index + 1}: duplicate re-sent after rejection — aborting this chunk`);
        state.duplicateAbort = true;
        return;
      }
      if (priorAttempts >= DUPLICATE_RESEND_WARN) {
        failures.push(
          `#${index + 1}: duplicate — this observation (same summary and source ids) was already recorded this pass`,
        );
        seenAttempts.set(key, priorAttempts + 1);
        return;
      }
      seenAttempts.set(key, priorAttempts + 1);
      records.push({
        summary,
        importance: raw.importance as Importance,
        sourceEntryIds: [...sourceEntryIds],
      });
      acceptedIndexes.push(index + 1);
    });
    const accepted = acceptedIndexes.length;
    // a fatal duplicate re-send ABORTS the chunk (pi's duplicateAbort): the
    // batch's accepts are discarded with the pass — the accepted count must
    // NOT feed the relay's no-progress reset, the whole call answers as a
    // DENY (nothing landed), and the relay ends the pass at the next step
    // boundary
    if (state.duplicateAbort) {
      abortRun(agentId, DUPLICATE_ABORT_REASON);
      return { deny: ["rejected:", ...failures].join("\n") };
    }
    noteAccepted(agentId, accepted);
    const lines: string[] = [];
    if (failures.length === EMPTY_RECORDS) {
      lines.push("accepted: all");
    } else {
      if (accepted > EMPTY_RECORDS) lines.push(`accepted: #${acceptedIndexes.join(", #")}`);
      lines.push("rejected:");
      lines.push(...failures);
    }
    // a STRING result — the engine's default output shape (string | blocks |
    // undefined) rejects OBJECT answers ("does not match its output shape").
    // An ALL-rejected batch answers as a DENY instead: the engine delivers
    // deny text to the model as an ERROR result, never a success-shaped ack;
    // the partial-reject path keeps the mixed ack
    const ack = lines.join("\n");
    const allRejected = accepted === EMPTY_RECORDS && failures.length > EMPTY_RECORDS;
    return allRejected ? { deny: ack } : { result: ack };
  };
}

// --- run input -------------------------------------------------------------

/** The Observer's chunk plan options — shared by the run and the repair plan
 *  (re-observe pre-computes its cumulative chunk window with the exact
 *  chunking its runs use). */
function observerChunkOptions(settings: SessionOwlConfig): ChunkOptions {
  return {
    tokenThreshold: settings.observerThresholdTokens,
    toolBlockCapTokens: settings.observerToolBlockCapTokens,
    includeThinking: settings.observerIncludeThinking,
    includeEntryId: true,
    // the platform's transcript ids are 36-char uuids — the chunk renders
    // sequential shorts and the executor resolves them back to stored ids
    shortEntryIds: true,
  };
}

/** Where a unit lies: its fork-point segment, and whether the conversation
 *  shares that segment with its family. */
interface UnitPlace {
  readonly segment: number;
  readonly shared: boolean;
}

/** One step of a run: a family member's entry to import, or a chunk to
 *  observe. */
type RunUnit = UnitPlace &
  (
    | { readonly kind: "import"; readonly planned: PlannedImport }
    | { readonly kind: "observe"; readonly chunk: RenderedChunk }
  );

/** The range one persisted observation entry covers. */
type CoveredRange = Pick<RenderedChunk, "firstEntryId" | "lastEntryId">;

/**
 * The run's steps in branch order. Each fork-point segment is planned on its
 * own (no chunk straddles a fork point), owl's own synthetic rows excluded: a
 * segment the conversation shares with its family first imports the whole
 * entries the family persisted there, then chunks what is left.
 */
function observerUnitsOf(
  unobserved: readonly SessionEntry[],
  settings: SessionOwlConfig,
  splitAfter: ReadonlySet<string>,
  family: FamilyObservations,
): RunUnit[] {
  const options = observerChunkOptions(settings);
  return segmentsAfter(unobserved, splitAfter).flatMap((segment, index) =>
    segmentUnits(
      segment.filter(notOwnSyntheticRow),
      { segment: index, shared: endsAtFork(segment, splitAfter) },
      family,
      options,
    ),
  );
}

/** One segment's steps: a shared segment's imports, then the chunks of what
 *  is left. */
function segmentUnits(
  observable: SessionEntry[],
  place: UnitPlace,
  family: FamilyObservations,
  options: ChunkOptions,
): RunUnit[] {
  const plan = place.shared ? segmentImports(observable, family, options) : { imports: [], rest: observable };
  return [
    ...plan.imports.map((planned): RunUnit => ({ ...place, kind: "import", planned })),
    ...buildChunks(plan.rest, options).map((chunk): RunUnit => ({ ...place, kind: "observe", chunk })),
  ];
}

/** The index just past the run of units of `segment` starting at `from`. */
function segmentEnd(units: readonly RunUnit[], from: number, segment: number): number {
  let end = from;
  while (end < units.length && units[end]?.segment === segment) end += 1;
  return end;
}

/** The entry ids the chunks of `units` observe. */
function observedIdsOf(units: readonly RunUnit[]): Set<string> {
  return new Set(units.flatMap((unit) => (unit.kind === "observe" ? [...unit.chunk.allowedIds] : [])));
}

/** A shared segment's imports and the entries left to observe after them. */
function segmentImports(
  observable: SessionEntry[],
  family: FamilyObservations,
  options: ChunkOptions,
): { imports: readonly PlannedImport[]; rest: SessionEntry[] } {
  if (family.size === NONE) return { imports: [], rest: observable };
  const groups = renderGroups(observable, options);
  const plan = planImports(groups, family);
  if (plan.imports.length === NONE) return { imports: [], rest: observable };
  const restIds = new Set(groups.slice(plan.restFrom).flatMap((group) => group.blocks.map((block) => block.entryId)));
  return { imports: plan.imports, rest: observable.filter((entry) => restIds.has(entry.id)) };
}

/** The chunk count a run over `unobserved` will produce — the repair plan's
 *  per-range contribution to the grand total (a repair imports nothing). */
export function planObserverChunkCount(
  unobserved: SessionEntry[],
  settings: SessionOwlConfig,
  splitAfter: ReadonlySet<string>,
): number {
  return observerUnitsOf(unobserved, settings, splitAfter, NO_FAMILY_OBSERVATIONS).length;
}

/** The family's observations when the run has a shared segment to import
 *  into (a failed read imports nothing — every stretch is observed). */
async function familyFor(input: ObserverRunInput, splitAfter: ReadonlySet<string>): Promise<FamilyObservations> {
  if (input.familyObservations === undefined) return NO_FAMILY_OBSERVATIONS;
  if (!input.unobserved.some((entry) => splitAfter.has(entry.id))) return NO_FAMILY_OBSERVATIONS;
  try {
    return await input.familyObservations();
  } catch (cause) {
    runsLog("observer: the family's observations could not be read — every stretch is observed", cause);
    return NO_FAMILY_OBSERVATIONS;
  }
}

/** The run's file-log line for its imports (none: no line). */
function logImports(units: readonly RunUnit[]): void {
  const imports = units.flatMap((unit) => (unit.kind === "import" ? [unit.planned] : []));
  if (imports.length === NONE) return;
  const records = imports.reduce((sum, planned) => sum + planned.records.length, EMPTY_RECORDS);
  const from = [...new Set(imports.map((planned) => planned.from))].join(", ");
  runsLog(
    `observer: imports ${imports.length} observation entries (${records} records) from ${from}; ` +
      `${units.length - imports.length} chunks to observe`,
  );
}

/** Input to `runObserver`. The run honors `signal` only — the caller owns the
 *  run-lock (the background trigger releases in its IIFE; compaction holds).
 *  `core` is the conversation's handle (getCore resolved BEFORE the lock). */
export interface ObserverRunInput {
  core: StageCore;
  store: StoreContext;
  settings: SessionOwlConfig;
  /** The unobserved renderable entries (the gap to cover this run). */
  unobserved: SessionEntry[];
  /** The gap entries a fork point follows: the gap is cut after each, so no
   *  chunk straddles a fork point (default: no cut). */
  splitAfter?: ReadonlySet<string>;
  /** The observation entries the conversation's family persisted — read by a
   *  run that has a shared segment (and again before a shared segment once
   *  another member released a claim), which then imports the whole entries
   *  it can before observing the rest (default: nothing is imported). */
  familyObservations?: () => Promise<FamilyObservations>;
  /** The family's claims: the run claims a shared segment's entries while it
   *  observes them, and first waits out another member's claim over them —
   *  re-reading the family after any member releases one — so it imports
   *  that member's results instead of observing them again (default: no
   *  claims, no waits). */
  familyClaims?: FamilyClaims;
  /** Abort signal (the caller's per-run controller). */
  signal: AbortSignal;
  /** The widget controller (opens the observe stage + drives the batch). */
  widget: StageWidget;
  /** Notify adapter (default: the logger-only stub). */
  notify?: StageNotify;
  /** The live master switch (default: enabled). Re-read after every block. */
  isEnabled?: () => boolean;
  /** Optional mid-catch-up Builder trigger: after each chunk's persist, the
   *  Observer awaits this; if it returns true the Builder ran and the observe
   *  stage re-asserts before the next chunk. */
  maybeBuild?: () => Promise<boolean>;
  /** Optional per-persist ledger flush (durability seam: the wiring passes
   *  the conversation's ledger flush — each completed chunk's records reach
   *  disk at persist time, the crash-window contract; absent in tests that
   *  assert buffering itself). */
  flushLedger?: () => Promise<void>;
  /** A caller-owned cumulative batch window: when several runs together cover
   *  one repair (re-observe over many small ranges), each run reports
   *  offset+done against the grand total so the widget carries one progress
   *  counter across the whole repair instead of per-run batches that flash
   *  1/1. Omitted: the run owns its own 0..totalChunks batch. */
  batchWindow?: { offset: number; total: number };
  /** Test seam — fake stage runner override. */
  runStageFn?: (input: EngineStageRunInput) => Promise<StageRunResultLike>;
  /** The dump seam (null/undefined = no dump — debugDumpLimit 0 or
   *  unwired).  */
  dumps?: StageDumpLocation | null;
}

/** A wrapper node paired with the observation it wraps, plus the prepared
 *  create_node delta (persistence pairs — built whole in the prepare phase,
 *  applied + persisted only when the chunk fully prepares). */
interface WrappedPair {
  readonly nodeId: NodeId;
  readonly obsId: ObsId;
  readonly obs: ReturnType<typeof makeObservation>;
  readonly delta: Extract<GraphDelta, { type: "create_node" }>;
}

// --- the run ---------------------------------------------------------------

/** The lead-ins of owl's own synthetic transcript rows (the compaction
 *  summary header and the attributed-reasoning row) — rows whose content is
 *  already-observed material by construction. */
const OWL_SYNTHETIC_LEADS: readonly string[] = ["# Memory", THINKING_ROW_LEAD];

/** True when the entry is a REAL conversation row the observer may cite
 *  (owl's own synthetic rows are skipped — never re-observed). */
function notOwnSyntheticRow(entry: SessionEntry): boolean {
  if (entry.type !== "message") return true; // other kinds are not the synthetic rows
  const message = (entry as { message?: { content?: unknown } }).message;
  const content = message?.content;
  let text: string | null = null;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block !== null && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        const t = (block as { text?: unknown }).text;
        if (typeof t === "string") {
          text = t;
          break;
        }
      }
    }
  }
  if (text === null) return true;
  for (const lead of OWL_SYNTHETIC_LEADS) {
    if (text.startsWith(lead)) return false;
  }
  return true;
}

/**
 * Run the Observer over the unobserved gap: cut it at the session family's
 * fork points, and per segment — in branch order — import the whole entries
 * a family member already persisted over a shared segment, claim the rest of
 * it (first waiting out another member's claim, then re-planning over what
 * that member persisted), and chunk and observe what is left: one engine
 * stage per chunk with the `record_observations` tool, each record validated
 * against its chunk's allowed-id set, valid records wrapped in `new` nodes,
 * persisted per chunk (an aborted chunk persists nothing for itself). Every
 * exit releases the run's claim. Honors `signal`; a timeout-class abort
 * throws StageTimeoutError; an engine failure propagates (the caller skips +
 * notifies).
 */
export async function runObserver(input: ObserverRunInput): Promise<void> {
  const notify = input.notify ?? loggerNotify(log.warn);
  const isEnabled = input.isEnabled ?? (() => true);
  if (input.signal.aborted) return;
  if (input.unobserved.length === EMPTY_GAP) return;

  const store = input.store;
  const core = input.core as CoreHandle;
  const model = input.settings.observerModel ?? input.settings.defaultModel;

  // owl's OWN synthetic rows never enter a chunk: the compaction summary is
  // the graph's own render and the attributed-reasoning row copies pre-cut
  // thinking that was observed before the compaction — both are by
  // construction already-observed material (their fixed lead-ins are the
  // discriminator; owl authored both texts).
  const observable = input.unobserved.filter(notOwnSyntheticRow);
  const splitAfter = input.splitAfter ?? NO_SPLIT;
  const claims = input.familyClaims;
  // the family read reflects every claim released before it starts
  let familyReadAt = claims?.othersReleased() ?? NONE;
  const family = await familyFor(input, splitAfter);
  if (input.signal.aborted) return;
  const units = observerUnitsOf(input.unobserved, input.settings, splitAfter, family);
  logImports(units);

  const entryById = new Map<string, SessionEntry>();
  for (const entry of observable) entryById.set(entry.id, entry);

  // A local resolver over the in-hand unobserved entries computes each
  // record's verbatim-source size hint without a store round-trip.
  const localResolver: EntryResolver = (ids) =>
    ids.map((id) => entryById.get(id)).filter((entry): entry is SessionEntry => entry !== undefined);

  let totalChunks = units.length;
  const batchOffset = input.batchWindow?.offset ?? 0;
  let batchTotal = input.batchWindow?.total ?? totalChunks;
  let stageOpened = false;
  let done = 0;
  // what the model was asked to observe and what it recorded (an import
  // needs no call and says nothing of the model)
  let observedChunks = 0;
  let modelRecords = 0;
  // unit-commit: one durable release every CHUNK_FLUSH_EVERY completed chunk
  // checkpoints (N counts CHUNKS, not extracted records — a kill mid-run
  // loses at most that unit) + a boundary drain when the run ends with a
  // partial unit pending
  const CHUNK_FLUSH_EVERY = 5;
  let chunksSinceFlush = 0;
  const unitFlush = async (): Promise<void> => {
    chunksSinceFlush += 1;
    if (chunksSinceFlush < CHUNK_FLUSH_EVERY) return;
    chunksSinceFlush = 0;
    if (input.flushLedger !== undefined) await input.flushLedger();
  };
  /** Drain a partial unit: the records persisted since the last checkpoint
   *  (a failed flush is logged — the next checkpoint carries them). */
  const drainUnit = async (): Promise<void> => {
    if (chunksSinceFlush === 0 || input.flushLedger === undefined) return;
    chunksSinceFlush = 0;
    try {
      await input.flushLedger();
    } catch (flushErr) {
      runsLog("observer unit flush failed", flushErr);
    }
  };
  // the claim this run holds over its current shared segment
  let held: { readonly segment: number; readonly release: () => void } | null = null;
  /** Let go of the held claim. What the run persisted under it is flushed
   *  first: a waiter reads it again — from the directory once this
   *  conversation's storage was released. */
  const letGo = async (): Promise<void> => {
    if (held === null) return;
    const { release } = held;
    held = null;
    try {
      await drainUnit();
    } finally {
      release();
    }
  };
  /** Let go of the claim once the unit at `index` ends its segment. */
  const letGoAfter = async (index: number): Promise<void> => {
    if (held === null || units[index]?.segment !== held.segment) return;
    if (segmentEnd(units, index, held.segment) === index + 1) await letGo();
  };
  /** Persist the covered range of the unit at `index`: its records wrapped
   *  in fresh `new` roots (the mid-catch-up Builder may fold after them), or
   *  the empty verdict. A segment's claim goes with its last unit. False when
   *  the run was aborted meanwhile. */
  const persistRange = async (
    range: CoveredRange,
    records: readonly RecordObservation[],
    index: number,
  ): Promise<boolean> => {
    // Every await before this one (the model call, the family read) is a
    // cross-key window: a parallel conversation's event swaps the
    // process-global core mid-run, and the persist below reads it LIVE —
    // re-pin this run's key or wrappers mint foreign ids and land in the
    // wrong graph, and the frontier advances in the wrong store.
    await reassertCore(core.key);
    if (records.length === EMPTY_RECORDS) {
      core.store.appendObservation(store, {
        coversFromId: range.firstEntryId,
        coversUpToId: range.lastEntryId,
        records: [],
        tokenCount: EMPTY_RECORDS,
      });
      await unitFlush(); // the skip marker rides the same unit checkpoints
      await letGoAfter(index);
      return true;
    }
    persistChunk(core, store, range, records, entryById, localResolver);
    await unitFlush(); // a unit checkpoint (the drain gathers every 5)
    input.widget.invalidateRoots();
    await letGoAfter(index);
    // Mid-catch-up Builder: fold the accumulated `new` roots when the
    // trigger says so; the stage re-asserts after a built fold. Never while
    // another member waits on this run's claim: the stretch's last chunk
    // lets go first, and the Builder runs then.
    if (input.maybeBuild !== undefined && (held === null || claims?.awaited() !== true)) {
      const built = await input.maybeBuild();
      if (input.signal.aborted) return false;
      if (built) input.widget.startStage(WIDGET_STAGE, { batch: { done: batchOffset + done, total: batchTotal } });
    }
    return true;
  };
  /** Re-plan the rest of the segment starting at `index` against a fresh
   *  family read (another member may have persisted it meanwhile). */
  const replanSegment = (index: number, fresh: FamilyObservations): void => {
    const unit = units[index];
    if (unit === undefined) return;
    const end = segmentEnd(units, index, unit.segment);
    const restIds = observedIdsOf(units.slice(index, end));
    const rest = observable.filter((entry) => restIds.has(entry.id));
    const replanned = segmentUnits(
      rest,
      { segment: unit.segment, shared: unit.shared },
      fresh,
      observerChunkOptions(input.settings),
    );
    units.splice(index, end - index, ...replanned);
    totalChunks = units.length;
    if (input.batchWindow === undefined) batchTotal = totalChunks;
    input.widget.setBatch(batchOffset + done, batchTotal);
    logImports(replanned);
  };
  /**
   * Make the unit at `index` ready to run. A claim ends with its segment. A
   * shared segment's first chunk to observe first takes in what the other
   * members released since the family was last read (re-planning the rest),
   * waits out another member's in-flight claim over the rest — holding no
   * claim itself — and then claims the rest. False when the run was aborted.
   */
  const gateUnit = async (index: number): Promise<boolean> => {
    for (;;) {
      const unit = units[index];
      if (unit === undefined) return true;
      if (held !== null && held.segment !== unit.segment) await letGo();
      if (claims === undefined || held !== null || unit.kind !== "observe" || !unit.shared) return true;
      const released = claims.othersReleased();
      if (released !== familyReadAt) {
        familyReadAt = released;
        const fresh = await familyFor(input, splitAfter);
        if (input.signal.aborted) return false;
        replanSegment(index, fresh);
        continue;
      }
      const restIds = observedIdsOf(units.slice(index, segmentEnd(units, index, unit.segment)));
      const holder = claims.heldElsewhere(restIds);
      if (holder === null) {
        held = { segment: unit.segment, release: claims.claim(restIds) };
        return true;
      }
      runsLog(`observer: waits for ${holder.key} — it is observing a stretch this conversation shares`);
      await settledOrAborted(holder, input.signal);
      if (input.signal.aborted) return false;
    }
  };
  /** Whether the master switch is off now (the stop is logged). */
  const disabledNow = (): boolean => {
    if (isEnabled()) return false;
    runsLog(`observer: stopping: session-owl disabled (after ${done}/${totalChunks} chunks)`);
    return true;
  };
  const ledger = makeLedgerHook(WIDGET_STAGE);
  const dumpHandle =
    input.dumps !== undefined && input.dumps !== null && input.settings.debugDumpLimit > 0
      ? openStageDump(OBSERVE_STAGE, input.settings.debugDumpLimit, { ...input.dumps, now: Date.now() })
      : null;
  enableStageDumpArchive(OBSERVE_STAGE, dumpHandle !== null);
  let headerWritten = false;
  try {
    input.widget.startStage(WIDGET_STAGE, { batch: { done: batchOffset, total: batchTotal } });
    stageOpened = true;
    for (let chunkIndex = 0; chunkIndex < units.length; chunkIndex += 1) {
      if (input.signal.aborted) return;
      // live master switch: disabling mid-run stops at the next chunk
      // boundary — completed chunks are durable, the tail re-observes later.
      // It is read again after the gate: a wait for another member's claim
      // may be long.
      if (disabledNow()) return;
      if (!(await gateUnit(chunkIndex))) return;
      if (disabledNow()) return;
      const unit = units[chunkIndex];
      if (unit === undefined) break;
      // a family member's entry over a shared stretch: written as this
      // Observer would have written it, no model call
      if (unit.kind === "import") {
        done += 1;
        input.widget.setBatch(batchOffset + done, batchTotal);
        if (!(await persistRange(unit.planned, unit.planned.records, chunkIndex))) return;
        continue;
      }
      const chunk = unit.chunk;
      observedChunks += 1;

      const records: RecordObservation[] = [];
      const toolState: RecordToolState = { attempted: 0, duplicateAbort: false };
      let boundAgent: string | null = null;

      const stageInput: EngineStageRunInput = {
        stage: OBSERVE_STAGE,
        systemPrompt: OBSERVER_SYSTEM,
        messages: [{ role: "user", content: chunk.text }],
        model,
        signal: input.signal,
        maxTokens: input.settings.observerMaxTokens,
        timeoutMs: input.settings.llmCallTimeoutMs,
        noProgressTurns: OBSERVER_NO_PROGRESS_TURNS,
        // the widget's model-call feed: the engine's stage events stream
        // through this sink into the tracker bridge (the during-run band
        // line renders from these — without it the line stays null)
        onEvent: (event) => input.widget.onEvent(event as never),
        onStageEnd: ledger.onStageEnd as unknown as EngineStageRunInput["onStageEnd"],
        modelRates: lookupModelRates,
        dumpPath: null,
        // bind the chunk's record body + forensics at spawn: the executor
        // layer serves only this agent for this chunk
        onSpawn: (agentId) => {
          boundAgent = agentId;
          const recordBody = makeRecordExecutor(chunk.allowedIds, chunk.idMap, agentId, records, toolState);
          bindAgentTools(agentId, {
            [RECORD_OBS_TOOL]: async (callEvent: Record<string, unknown>) => {
              const answer = await recordBody(callEvent);
              // persisted evidence: which array the executor filled, next to
              // what the chunk end will see. An ALL-rejected batch answers
              // as a DENY (no result field) — stringify null, never undefined
              try {
                log.info(
                  `observer record execute: agent=${agentId} records-len=${records.length} chunk=${chunkIndex + 1}/${totalChunks} answer=${JSON.stringify((answer as { result?: unknown }).result ?? null).slice(0, 60)}`,
                );
              } catch (err) {
                // diagnostics never throw — but the logger itself failing is
                // still said: sayError retries both transports (console only
                // when both refuse), message + stack
                try {
                  sayError(`session-owl: diagnostics failed: ${errDetail(err)}`);
                } catch (sayErr) {
                  log.info(`observer diagnostics failed AND the error transport refused: ${errDetail(sayErr)}`);
                }
              }
              return answer;
            },
          });
          const run = getStageRun(agentId);
          if (run !== undefined) {
            recordDumpSection(
              run,
              `<chunk i="${chunkIndex + 1}/${totalChunks}">\n<allowed>\n${[...(chunk.idMap?.keys() ?? chunk.allowedIds)].join("\n")}\n</allowed>\n`,
            );
          }
        },
      };

      const run = input.runStageFn ?? runStage;
      let timedOut = false;
      let result: StageRunResultLike;
      try {
        if (dumpHandle !== null && input.dumps !== undefined && input.dumps !== null) {
          // the header once, then EVERY chunk's input PRE-CALL (pi's
          // durability: a call that dies still leaves its input record)
          if (!headerWritten) {
            headerWritten = true;
            const spec = STAGE_TOOL_SPECS.find((s) => s.name === RECORD_OBS_TOOL);
            const placed = await appendHeaderDurable(
              input.dumps.fs,
              dumpHandle,
              stageDumpHeader(
                OBSERVE_STAGE,
                dumpHandle.startedIso,
                OBSERVER_SYSTEM,
                [
                  {
                    name: RECORD_OBS_TOOL,
                    description: spec?.description,
                    parameters: spec?.inputSchema ?? { type: "object" },
                  },
                ],
                { session: dumpHandle.session, agent: dumpHandle.agent },
              ),
            );
            if (!placed) runsLog("observer dump header not placed after retry");
          }
          await appendDump(
            input.dumps.fs,
            dumpHandle,
            `<input>\n${renderStageInputMessages(
              stageInput.messages as unknown as Parameters<typeof renderStageInputMessages>[0],
            )}\n</input>\n`,
          );
        }
        result = await run(stageInput);
        timedOut = result.timedOut;
      } catch (cause) {
        // Propagate (timeout / engine failure / server down) so the caller
        // cancels + surfaces. An abort is not an error — return cleanly.
        if (input.signal.aborted) return;
        // the context-budget boundary: the machinery veto marked the chunk
        // (or the model side refused the request for length) — the records
        // already collected persist and the next chunk spawns fresh
        if (isContextLimitClass(cause, boundAgent)) {
          runsLog("observer chunk ended at the model's context limit", cause);
          result = { abortReason: "context-limit" } as StageRunResultLike;
        } else {
          throw cause;
        }
      } finally {
        unbindAgentTools(boundAgent ?? "");
        done += 1;
        input.widget.setBatch(batchOffset + done, batchTotal);
      }
      // a per-LLM-call timeout or a relay timeout-class abort (stall,
      // max-turns runaway) — pi's StageTimeoutError path.
      if (timedOut || isTimeoutClass(result, input.signal)) {
        throw new StageTimeoutError("Observer", input.settings.llmCallTimeoutMs);
      }
      // the model side failed mid-run (engine api_error row): not a verdict,
      // no coverage — the takeover skips and the session stays uncompacted
      const fatalModel = takeStageFatalModelError(OBSERVE_STAGE);
      if (fatalModel !== null) throw new ModelUnavailableError(fatalModel);
      // the chunk's rows/sections drain NOW (per-chunk durability — a crash
      // in a LATER chunk keeps this one's dump content)
      if (dumpHandle !== null && input.dumps !== undefined && input.dumps !== null) {
        try {
          await appendRunParts(
            input.dumps.fs,
            dumpHandle,
            partsFromArchive(takeStageDump(OBSERVE_STAGE) ?? EMPTY_ARCHIVE),
          );
        } catch (drainErr) {
          runsLog("observer dump drain failed", drainErr);
        }
      }
      // Duplicate fatal-abort (pi's duplicateAbort): the pass is not a
      // verdict — NOTHING persists (no records, no empty verdict; the
      // frontier stays put) so the next trigger or compaction re-observes
      // this range from scratch. The run stops here: persisting a LATER
      // chunk would advance the frontier past this hole and silently skip
      // the range forever.
      if (toolState.duplicateAbort) {
        runsLog(
          `observer: chunk ${chunkIndex + 1}/${totalChunks} aborted — duplicate re-sent after rejection (covers ${chunk.firstEntryId}..${chunk.lastEntryId})`,
        );
        notify(
          "Observer aborted a chunk: the model re-sent an already-rejected duplicate. The chunk stays unobserved and will be retried",
          "warning",
        );
        return;
      }
      // this chunk completed → persist IMMEDIATELY (per-chunk durability).
      try {
        log.info(`observer persist decide: chunk=${chunkIndex + 1}/${totalChunks} records-len=${records.length}`);
      } catch (err) {
        // diagnostics never throw — but the logger itself failing is still
        // said: sayError retries both transports, console only when both refuse
        try {
          sayError(`session-owl: diagnostics failed: ${errDetail(err)}`);
        } catch (sayErr) {
          log.info(`observer diagnostics failed AND the error transport refused: ${errDetail(sayErr)}`);
        }
      }
      // 0 records — the model's verdict, or the call was aborted mid-flight
      // (an aborted call is NOT a verdict: the range stays unobserved).
      if (records.length === EMPTY_RECORDS && input.signal.aborted) return;
      modelRecords += records.length;
      if (!(await persistRange(chunk, records, chunkIndex))) return;
      // an all-bad chunk (every record cited a foreign id) — the user is warned.
      if (toolState.attempted > EMPTY_RECORDS && records.length === EMPTY_RECORDS) {
        notify("Observer skipped a chunk: all observations cited invalid source ids", "warning");
      }
      // persist the cumulative usage ledger PER CHUNK so an interrupted run
      // keeps the tally for every completed chunk.
      if (ledger.hasUsage()) persistLedger(store);
    }

    if (input.signal.aborted) return;

    if (observedChunks > NONE && modelRecords === EMPTY_RECORDS) {
      notify("Observer returned no observations", "warning");
    }
  } catch (cause) {
    // Applied chunks are already durable; the error propagates to the caller
    // (the launch wrapper skips + notifies; compaction cancels + surfaces).
    runsLog("observer run failed", cause);
    throw cause;
  } finally {
    // boundary: drain a partial unit (records persisted since the last
    // checkpoint — also covers the abort/error exit), then let go of the
    // last segment's claim (a waiter observes the leftovers itself)
    await letGo();
    await drainUnit();
    if (stageOpened) input.widget.endStage();
    if (dumpHandle !== null && headerWritten && input.dumps !== undefined && input.dumps !== null) {
      try {
        // the final drain + footer (header, each chunk's input, and earlier
        // chunks' rows landed per-chunk)
        await flushRunDump(input.dumps.fs, dumpHandle, partsFromArchive(takeStageDump(OBSERVE_STAGE) ?? EMPTY_ARCHIVE));
      } catch (dumpErr) {
        runsLog("observer dump flush failed", dumpErr);
      }
    }
  }
}

// --- persist helpers -------------------------------------------------------

/** Wrap a range's records (a chunk's, or an imported entry's) in fresh `new`
 *  root nodes + persist immediately: one graph_delta batch (wrapper
 *  create_node + record_observation pairs in live order) and one observation
 *  entry spanning the range. The batch is prepared WHOLE before anything
 *  applies, so a mid-prepare throw leaves the graph exactly as it was. */
function persistChunk(
  core: CoreHandle,
  store: StoreContext,
  chunk: CoveredRange,
  records: readonly RecordObservation[],
  entryById: Map<string, SessionEntry>,
  resolver: EntryResolver,
): void {
  const graph = core.store.getGraphStore().graph;
  // trace seam: which conversation's graph object the wrappers mint into
  runsLog(
    `observer persist: key=${core.key} trace#${String((graph as unknown as { owlTrace?: number }).owlTrace ?? "?")} ` +
      `nodes=${graph.nodes.size} nextNode=${graph.nextNodeId} nextObs=${graph.nextObsId} records=${records.length}`,
  );
  assertGraphStructure(graph, "persist_chunk");
  const pairs: WrappedPair[] = [];
  let nodeSeq = graph.nextNodeId;
  let obsSeq = graph.nextObsId;
  for (const record of records) {
    const nodeId = `n${nodeSeq}` as NodeId;
    nodeSeq += 1;
    const obsId = `o${obsSeq}` as ObsId;
    obsSeq += 1;
    const firstSource = record.sourceEntryIds.map((id) => entryById.get(id)).find((entry) => entry !== NO_SOURCE_ENTRY);
    const timestamp =
      firstSource !== undefined ? toStoredTimestamp(firstSource.timestamp as unknown as string) : nowStoredTimestamp();
    const counts = core.details.computeDetailsAndCache(obsId, record.sourceEntryIds, resolver);
    const delta = {
      type: "create_node",
      id: nodeId,
      summary: record.summary,
      importance: record.importance,
      parentNode: null,
      state: "new",
    } as const;
    pairs.push({
      nodeId,
      obsId,
      delta,
      obs: makeObservation({
        id: obsId,
        summary: record.summary,
        importance: record.importance,
        sourceEntryIds: record.sourceEntryIds,
        timestamp,
        parentNode: nodeId,
        detailsLines: counts?.lines,
        detailsTokens: counts?.tokens,
      }),
    });
  }
  for (const pair of pairs) {
    applyCreateNode(graph, {
      id: pair.delta.id,
      summary: pair.delta.summary,
      importance: pair.delta.importance,
      parentNode: null,
      state: "new",
    });
    applyRecordObservation(graph, { obs: pair.obs });
  }
  core.store.appendGraphDeltaBatch(
    store,
    pairs.flatMap((pair) => [pair.delta, { type: "record_observation", obs: { ...pair.obs } } as const]),
  );
  let tokenCount = 0;
  const serializedRecords = pairs.map((pair) => {
    tokenCount += pair.obs.detailsTokens ?? 0;
    return encodeObservation(pair.obs);
  });
  const entry: ObservationEntry = {
    coversFromId: chunk.firstEntryId,
    coversUpToId: chunk.lastEntryId,
    records: serializedRecords,
    tokenCount,
  };
  core.store.appendObservation(store, entry);
}
