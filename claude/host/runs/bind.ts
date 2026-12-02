// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The conversation binding — the runtime assembly the register wiring hands
// to the trigger boundaries, the compaction gate, and the commands. One
// instance per conversation (memoized; the conversation's dispose list
// releases it): the storage assembly's live writers, the core
// multiplexer's serialized pin, the capture pipeline's entry view, the
// live settings read, the widget bridge, and the REAL stage runs bound
// over all of it. Every external surface rides the bridge capsules (armed
// at every hook entry); this module never touches an engine object.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionOwlConfig } from "../../core/src/config/schema.js";
import { log } from "../../core/src/log.js";
import { OBSERVATION_TYPE } from "../../core/src/store/codecs.js";
import type { GraphStore } from "../../core/src/store/graph-store.js";
import { makeMaybeBuilder } from "../../core/src/triggers.js";
import { type SessionOwlGraph as GraphShape, SessionOwlGraph } from "../../core/src/types.js";
import { entriesForCache, getCapture } from "../capture/append-handler.js";
import { makeEntryResolver } from "../capture/details-bridge.js";
import { type ClaudeRow, groupRows } from "../capture/grouper.js";
import type { OwlCommandDeps } from "../commands/handlers.js";
import { loadStoreState } from "../start/backfill.js";

/** The pin's load budget: the answer must land under the host's ~10s
 *  tool-call cut, so the pin gives up waiting at the same margin the
 *  search uses — the surface then denies with a temporary-unavailable
 *  text instead of dying with the worker. */
const STORE_LOAD_BUDGET_MS = 8_000;

/** The pin expired its load budget: the store is still loading. Served
 *  surfaces map this to a temporary-unavailable denial (the model retries
 *  later); the load itself keeps running in the background. */
export class StoreLoadingError extends Error {
  constructor() {
    super("the session-owl store is still loading");
    this.name = "StoreLoadingError";
  }
}

export async function raceLoadBudget<T>(load: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      load,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StoreLoadingError()), STORE_LOAD_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

import {
  type CompactionHookDeps,
  type CompactionRuns,
  compactionCountOf,
  noteCompactionCount,
} from "../compaction/hook.js";
import { isConflictPaused } from "../conflicts/pause.js";
import { type CoreHandle, getCore } from "../core-instances.js";
import type { StageDumpLocation } from "../dumps/module.js";
import * as bridge from "../engine-bridge.js";
import { inheritedOf } from "../fork/base.js";
import { familyClaimsFor } from "../fork/claims.js";
import { forkBaseFor, forkPointsOf } from "../fork/registry.js";
import { type FamilyObservations, familyObservationsOf } from "../fork/reuse.js";
import { splitAfterIds } from "../fork/segments.js";
import { type ConfirmFn, makeNotifyAdapter } from "../notify/adapter.js";
import { checkpointService } from "../rewind/checkpoint-service.js";
import { getInstalledSettingsHandle, PORT_DEFAULTS_CONFIG } from "../settings/consumer.js";
import { PORT_KEEP_RECENT_TOKENS_DEFAULT } from "../settings/port-fields.js";
import { runMirrorCompact } from "../start/compact-mirror.js";
import { captureInitialPrompt } from "../start/initial-prompt.js";
import { runLedgerHeal } from "../start/ledger-heal.js";
import * as state from "../state.js";
import { serveStatusReport } from "../status/report.js";
import { getSessionStorage } from "../storage/session-storage.js";
import { newSnapshotId, persistSnapshotText } from "../storage/snapshot.js";
import type { PreparedContext } from "../storage/store-context.js";
import { compactionRunAnchorFrom } from "../storage/store-context.js";
import {
  collectOwnSummariesFromBranch,
  normalizeSummaryText,
  noteOwnSummary,
  ownSummariesFor,
  setOwnSummaries,
} from "../storage/summary-identity.js";
import { makeTodoBridge } from "../todo/bridge-consumer.js";
import { transcriptPathNow } from "../transcript-location.js";
import { makeTriggerCtx, windowFor } from "../triggers/context.js";
import { evaluateAndLaunch, type TriggerHostDeps, type TriggerRuns } from "../triggers/eval.js";
import { acquireForCompaction, acquireForExtract, acquireOrSkip } from "../triggers/run-locks.js";
import { requestIdleRefresh } from "../widget/line-store.js";
import { createWidgetBridge, type WidgetBridge } from "../widget/tracker-bridge.js";
import { runBuilder } from "./builder.js";
import { goalExtractSettled, runGoalExtract } from "./goal-extract.js";
import { goalModelSetting, makeGoalCompleter } from "./goal-extract-complete.js";
import { runObserver } from "./observer.js";
import { runReuseRebuild } from "./reuse-rebuild.js";
import { sessionStartMsFromBranch } from "./seams.js";
import { runSelector } from "./selector.js";

/** The bound conversation — see the module comment. */
export interface ConversationBinding {
  readonly key: string;
  readonly sessionId: string;
  readonly agentId: string | null;
  /** Live settings (the installed handle's read; the port's schema defaults
   *  before init — the same composite the handle normalizes through, so the
   *  pre-init window resolves identically, haiku background model included). */
  settings(): SessionOwlConfig;
  /** The live master switch: enabled AND not conflict-paused. */
  isEnabled(): boolean;
  /** The conflict pause (live). */
  isPaused(): boolean;
  /** Pins the conversation's core through the multiplexer's serialized swap. */
  pinCore(): Promise<CoreHandle>;
  /** Re-derive the prepared state over the durable files: the timer-lane
   *  bootstrap ladder's follow-up (its batches are on disk and the live
   *  binding must serve them, not its pre-ladder stump) and the explicit
   *  invalidation for any later re-load. In-flight pins keep their own
   *  promise; the next pin sees the fresh state. */
  reprepareStore(): void;
  /** The pinned conversation's graph (the last pin's reference; the empty
   *  graph before the first pin — never throws; the band's idle line waits
   *  for the first pin instead of drawing its zeros). */
  graph(): GraphShape;
  /** The pinned conversation's graph store singleton view. */
  graphStore(): GraphStore;
  /** The conversation's observer frontier (post-pin). */
  observerFrontier(): string | null;
  /** The store's observation coverage list (the stale-frontier heal's
   *  coverage anchor). */
  observationCoverages(): ReadonlyArray<{
    coversFromId: string | null;
    coversUpToId: string;
    sourceEntryIds: string[];
  }> | null;
  /** The conversation's entry view (the capture grouper over the row cache). */
  branch(): SessionEntry[];
  /** The entry view's leaf id (null when empty). */
  leafId(): string | null;
  /** The stage widget (the tracker bridge instance for this conversation). */
  readonly widget: WidgetBridge;
  /** The evaluator's deps, runs bound to the real stage-run modules. */
  triggerDeps(): TriggerHostDeps;
  /** The compaction gate's deps (the takeover's named inputs, all bound;
   *  the rewind-check capsule arrives from the wiring — it spells the
   *  platform calls). */
  compactionDeps(extras: { rewindCheck: () => Promise<void> }): CompactionHookDeps;
  /** The /owl-* command bodies' deps (browse/maintenance arms; the
   *  confirm + rewind-check capsules arrive from the wiring). */
  commandDeps(extras: {
    confirm: ConfirmFn;
    checkThenServe: (key: string) => Promise<void>;
    openViewer?: (title: string, text: string) => void;
  }): OwlCommandDeps;
  /** Fire the goal extraction for this conversation (never throws). */
  launchGoalExtract(verbatim: string): Promise<void>;
  /** The mid-session initial-prompt capture (pi's every-turn-end gate);
   *  answers the captured text, or null when this conversation's initial
   *  prompt is already captured (idempotent). */
  captureInitialPromptForTurn(): Promise<string | null>;
  /** Drop the instance's memo (the conversation's dispose hook). */
  dispose(): void;
}

// ---- module state ----------------------------------------------------------

const bindings = new Map<string, ConversationBinding>();
/** The process's session cwd (the dumps' per-project dir stem; captured at
 *  the session bootstrap from the hook envelope). */
let sessionCwd = "";

/** Record the session cwd (the bootstrap hands the envelope's cwd over). */
export function setSessionCwd(cwd: string): void {
  sessionCwd = cwd;
}

/** Test isolation. */
export function _resetBindings(): void {
  bindings.clear();
  sessionCwd = "";
}

/** Test/inspection seam: whether a conversation binding exists (the compact
 *  decline, for one, must leave a disabled subagent loop unbound). */
export function hasBinding(key: string): boolean {
  return bindings.has(key);
}

/** One binding per conversation (memoized; releaseBinding/dispose drops it). */
export function getBinding(key: string, sessionId: string, agentId: string | null): ConversationBinding {
  const existing = bindings.get(key);
  if (existing !== undefined) return existing;

  const storage = getSessionStorage(key, sessionId, agentId);
  const services = () => bridge.currentServices();
  /** False once the session ends: a pin still loading then must not
   *  rebuild the torn-down conversation (registry entry, resident core). */
  const live = state.conversationLiveness();

  // The conversation's prepared store context — the runtime fold of its
  // segment files (the boot backfill's own prepare is the same
  // deterministic fold; both derive identical state).
  let prepared: Promise<PreparedContext> | null = null;
  const preparedCtx = (): Promise<PreparedContext> => {
    // Hydrate the durable mirror batches first (once per binding): an agent
    // loop's storage is RELEASED at each of its turn ends and the re-created
    // MirrorWriter starts EMPTY — without adopting the flushed batches back,
    // the branch (and the compaction gate's catch-up over it) would read a
    // stump of just the post-release rows while the conversation's rows sit
    // unread on disk. The main conversation's storage is never released
    // mid-session (its live index already holds every row — adoption dedups
    // to a no-op), and pi is structurally immune (each subagent runs its own
    // process, whose boot backfill adopts from disk at start).
    if (prepared !== null) return prepared;
    let baseUnread = false;
    const started = (async () => {
      // the cross-lane lock + re-check: if the OTHER lane (the boot
      // backfill) already derived this session's prepared state and
      // nothing invalidated it, this lane reuses it — a fast exit, no
      // second sweep/fold. Parallel callers share this very promise (the
      // memo IS the lock); sequential callers re-enter here after a reset
      // and re-check the stamp first.
      const parked = storage.sharedPrepared;
      if (parked !== null && parked !== undefined && parked.sessionId === sessionId) {
        return parked.context;
      }
      // the session start's load still running: join it — the same fold
      // started twice doubles the resume time of a large session
      const booting = storage.bootPreparing;
      if (booting !== null && booting !== undefined && booting.sessionId === sessionId) {
        try {
          return await booting.promise;
        } catch (err) {
          log.info(`binding ${key}: the start ended without a load — deriving here: ${errText(err)}`);
        }
      }
      // The session transcript is the MAIN loop's file, and every
      // transcript-driven seam below (the re-mirror, the artifact heal, the
      // over-cap ladder) rewrites the main conversation's store. A subagent
      // loop's rows arrive through its own capture and its batches live in
      // its own directory: its load is mirror-only.
      const isMainLoop = agentId === null;
      // a fork loop serves its base ahead of its own state (a pending base
      // is awaited, a resumed fork's restored from its descriptor)
      const base = isMainLoop
        ? null
        : await forkBaseFor(key, storage).catch((err: unknown) => {
            baseUnread = true;
            throw err;
          });
      const loaded = await loadStoreState(storage.mirror, storage.ledger, {
        sessionId,
        runAnchor: storage.runAnchor,
        ...(base !== null ? { inherited: inheritedOf(base) } : {}),
        fs: storage.fs,
        // a session that entered a worktree had its transcript moved with it
        transcriptPath: isMainLoop ? await transcriptPathNow(sessionId) : null,
        compactMirror: async () => {
          if (!isMainLoop) return false;
          try {
            const svcs = services();
            const configDir = state.getCachedConfigDir();
            const transcriptPath = state.getCurrentTranscriptPath();
            if (configDir === null || transcriptPath === null) return false;
            const report = await runMirrorCompact(
              {
                runProcess: (argv: string[]) => svcs.processRun(argv) as Promise<{ stdout: string; exitCode: number }>,
                log: (message: string, err?: unknown) =>
                  log.warn(
                    message + (err === undefined ? "" : `: ${err instanceof Error ? err.message : String(err)}`),
                  ),
              },
              { pluginRoot: svcs.pluginRoot() as string, configDir, sessionId, transcriptPath },
            );
            return report.done;
          } catch (err) {
            log.warn(`mirror heal seam failed: ${err instanceof Error ? err.message : String(err)}`);
            return false;
          }
        },
        // restated lineage storage heals through the process seam mid-load:
        // detect, rewrite, re-read (never throws — a missing seam loads the
        // redundant stream and a later load retries)
        healLedger: async () => {
          try {
            const svcs = services();
            return await runLedgerHeal(
              {
                runProcess: (argv: string[]) => svcs.processRun(argv) as Promise<{ stdout: string; exitCode: number }>,
                log: (message: string, err?: unknown) =>
                  log.warn(
                    message + (err === undefined ? "" : `: ${err instanceof Error ? err.message : String(err)}`),
                  ),
              },
              { pluginRoot: svcs.pluginRoot() as string, sessionDir: storage.dir },
            );
          } catch (err) {
            log.warn(`ledger heal seam failed: ${err instanceof Error ? err.message : String(err)}`);
            return { done: false };
          }
        },
        // the over-cap ladder cannot run inside a hook budget (the ~10s
        // tool-call cut): arm it on the timer lane — the SAME per-session
        // lane the boot's inline run uses — and answer "not run inline" so
        // this load reports the honest degraded backlog while the ladder
        // recovers the rest out-of-band
        ...(isMainLoop && services().armBootstrap !== undefined
          ? {
              bootstrapOverCap: (transcriptPath: string) => {
                services().armBootstrap(transcriptPath);
                return Promise.resolve(false);
              },
            }
          : {}),
      });
      storage.sharedPrepared = { context: loaded.prepared, sessionId };
      return loaded.prepared;
    })();
    prepared = started;
    // a fork base that could not be read is no answer: the next pin reads it
    // again (any other failed load stays until the store is re-prepared)
    started.catch(() => {
      if (baseUnread && prepared === started) prepared = null;
    });
    return started;
  };

  const reprepareStore = (): void => {
    prepared = null;
    pinnedHandle = null;
    storage.sharedPrepared = null;
  };

  const settings = (): SessionOwlConfig => {
    const handle = getInstalledSettingsHandle();
    const base = handle === null ? PORT_DEFAULTS_CONFIG : handle.getSettings();
    // The subagent-mode override: an agent-scoped conversation with
    // "on-compaction" defers its Observer to the compaction catch-up — the
    // effective settings carry observerMode "on-compaction" for THIS
    // conversation only (the vendored matrix then skips the turn-boundary
    // observer arm; the Builder/Selector cadences stay as configured). The
    // main conversation and every other mode read through untouched.
    if (agentId !== null && base.subagentMode === "on-compaction") {
      return { ...base, observerMode: "on-compaction" };
    }
    return base;
  };
  const isPaused = (): boolean =>
    isConflictPaused(() => ({ enabled: state.isOwlEnabled(), ignoreConflicts: state.isOwlIgnoreConflicts() }));
  const isEnabled = (): boolean => state.isOwlEnabled() && !isPaused();

  const mirrorRows = (): ClaudeRow[] => {
    const out: ClaudeRow[] = [];
    for (const uuid of storage.mirror.arrivalOrder()) {
      const row = storage.mirror.rowByUuid(uuid)?.row;
      if (row !== undefined) out.push(row as ClaudeRow);
    }
    return out;
  };

  // The branch rows = the durable mirror (arrival order — the backfill's rows
  // included, so a restarted process sees the full history) overlaid with the
  // capture cache's not-yet-flushed rows. The cache ALONE would hand a
  // post-restart compaction an empty branch: the kept-tail cut could not map,
  // tail thinking could not be collected.
  const branchRows = (): ClaudeRow[] => {
    // rewind-aware: rows the reconciliation marked DEAD never re-enter the
    // served branch — the observer's re-observe scope (a rescan after a
    // rewind) and the compaction context both stay on the live branch; the
    // mirror itself keeps every row (chronological order)
    const dead = checkpointService().deadRowsFor(key);
    const seen = new Set<string>();
    const rows: ClaudeRow[] = [];
    for (const row of mirrorRows()) {
      seen.add(row.uuid);
      if (!dead.has(row.uuid)) rows.push(row);
    }
    const cap = getCapture(key);
    if (cap !== undefined) {
      for (const row of cap.rowCache.values()) {
        if (!seen.has(row.uuid) && !dead.has(row.uuid)) rows.push(row);
      }
    }
    return rows;
  };

  /** The gap entries a fork point of the session follows (the Observer cuts
   *  its gap after each — no chunk straddles a fork point). */
  const observerSplitAfter = (unobserved: readonly SessionEntry[]): ReadonlySet<string> => {
    const points = forkPointsOf(sessionId);
    if (points.size === 0 || unobserved.length === 0) return new Set<string>();
    return splitAfterIds(
      unobserved.map((entry) => entry.id),
      branchRows().map((row) => row.uuid),
      points,
    );
  };
  /** The observation entries the session's other conversations persisted
   *  (the Observer imports them over the stretches it shares with them) —
   *  none that this conversation's own last plain rescan voided. */
  const familyObservations = async (): Promise<FamilyObservations> => {
    const prepared = await preparedCtx();
    return await familyObservationsOf(sessionId, key, storage.fs, [
      prepared.recordsRef.flushed,
      storage.ledger.liveRecords(),
    ]);
  };
  /** The session family's claims over the stretches it shares (no two
   *  members observe one stretch at once). */
  const familyClaims = familyClaimsFor(sessionId, key);

  let pinnedGraph: GraphShape = new SessionOwlGraph({
    nodes: new Map(),
    observations: new Map(),
    nextObsId: 1,
    nextNodeId: 1,
  });
  /** The last pin's store view (captured at pin time — the same no-intervening-
   *  awaits discipline the vendored decisions follow). */
  let pinnedStoreView: GraphStore | null = null;
  /** The resolved store context of the last pin — the sync seams (the
   *  rescan reset) need it without re-awaiting the prepared fold. */
  let resolvedCtx: PreparedContext["ctx"] | null = null;
  /** The last pin's core handle — the module-surface route (the multiplexer's
   *  rule: the stateful core is reached through the handle, never a static
   *  value import). */
  let pinnedHandle: CoreHandle | null = null;

  const pinCore = async (): Promise<CoreHandle> => {
    // The budget: a tool.call surface runs under the host's ~10s cut, and a
    // first pin on a huge store (transcript read + sweep + fold) can
    // outlive it — the worker would be replaced and every armed state
    // would die with it. The pin therefore races the load against the same
    // under-the-cut margin the search uses: on expiry the surface answers
    // a temporary-unavailable denial (the model retries later) while the
    // load keeps running in the background and the NEXT pin reuses it.
    const prepared = await raceLoadBudget(preparedCtx());
    if (!live()) throw new state.SupersededError(`conversation ${key} pin`);
    const ctx = prepared.ctx;
    resolvedCtx = ctx;
    const handle = await getCore(key, {
      ctxFactory: () => ctx,
      resolverFactory: () =>
        makeEntryResolver({ rows: () => mirrorRows(), version: () => storage.mirror.rowVersion() }),
    });
    pinnedHandle = handle;
    const storeView = handle.store.getGraphStore();
    setOwnSummaries(storeView, collectOwnSummariesFromBranch(ctx.getBranch(ctx.getLeafId())));
    // the snapshot's compaction counter rides the pin (the footer count's
    // source): monotonic per store view, so a not-yet-refreshed older
    // snapshot never clobbers a just-answered count; a rewind's fresh view
    // starts over from the older LIVE snapshot the reconciliation serves
    const snapDetails = prepared.resolvedSnapshot()?.details as { compactionsAfter?: unknown } | undefined;
    if (snapDetails !== undefined && typeof snapDetails.compactionsAfter === "number") {
      noteCompactionCount(storeView, snapDetails.compactionsAfter);
    }
    pinnedStoreView = storeView;
    pinnedGraph = storeView.graph;
    return handle;
  };

  // The one-shot model capsule (goal extraction) — literal at the arm site,
  // data here. The skip/answer diagnostics ride the FILE log too (the uiLog
  // debug line alone made "no model resolvable" invisible in production).
  const completer = makeGoalCompleter({
    complete: (req, opts) => services().modelComplete(req, opts) as never,
    getModel: () => goalModelSetting(settings().observerModel, settings().defaultModel, state.getSessionModel()),
    log: (message) => {
      services().log(message);
    },
  });

  function errText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  const dumps = (): StageDumpLocation => ({
    fs: {
      readText: (p) => services().fsRead(p),
      writeText: (p, t) => services().fsWrite(p, t),
      listDir: async (p) => {
        try {
          // the platform list returns entry objects ({name, kind}), not
          // strings — map to names (a bare string passes through)
          const entries = (await services().fsList(p)) as Array<string | { name?: unknown }>;
          if (!Array.isArray(entries)) return [];
          return entries.map((e) => (typeof e === "string" ? e : typeof e?.name === "string" ? e.name : ""));
        } catch (err) {
          log.info(`dumps fs listDir failed, treated as empty (${p}): ${errText(err)}`);
          return [];
        }
      },
      statMtime: async (p) => {
        try {
          const st = (await services().fsStat(p)) as { mtimeMs?: number } | null;
          return st?.mtimeMs ?? null;
        } catch (err) {
          log.info(`dumps fs stat failed, treated as missing (${p}): ${errText(err)}`);
          return null;
        }
      },
    },
    baseDir: `${state.getCachedConfigDir() ?? ""}/session-owl`,
    cwd: sessionCwd,
    // the debugging attribution (the dumps dir is per-project): which
    // session — and subagent loop, when the agent id is known — wrote this
    // file rides the <dump> header.
    session: sessionId,
    agent: agentId,
  });

  const notify = makeNotifyAdapter((text) => services().uiLog(text));

  const widget: WidgetBridge = createWidgetBridge({
    getSettings: settings,
    getGraph: () => pinnedGraph,
    graphReady: () => pinnedStoreView !== null,
    resolveContextWindow: (modelId) => {
      if (modelId === null) return null;
      return windowFor(sessionId);
    },
    theme: PLAIN_THEME,
    width: () => 100,
    getSurfaces: async () => (await services().sessionSurfaces()) as string[],
    uiInvalidate: () => services().uiInvalidate(),
    uiStatus: (text) => services().uiStatus(text),
    isConflictPaused: isPaused,
    bootstrapBlockedCommand: () => (state.isOwlEnabled() ? state.getBootstrapBlockedCommand() : null),
    scope: agentId === null ? "main" : "agent",
    log: (message) => {
      // both sinks: the production file log and the engine debug log — a
      // live session's widget dispatch failures were otherwise invisible
      // (uiLog to:"debug" writes nowhere without --debug). Each sink guards:
      // this runs inside issue()'s catch too, where a second throw would
      // surface as an unhandled rejection on an unarmed bridge.
      try {
        services().widgetLog(message);
      } catch (err) {
        /* the bridge un-armed (kit contexts) — the debug sink still gets it */
        log.info(`widget log sink unavailable: ${errText(err)} — ${message}`);
      }
      try {
        services().uiLog(message, { to: "debug" });
      } catch (err) {
        /* same guard for the engine sink */
        log.info(`widget debug sink unavailable: ${errText(err)} — ${message}`);
      }
    },
  });

  // The conversation's opening frame draws the identity mark alone — the
  // band rendered before this binding existed. Pinning the core once the
  // store fold lands gives the idle line this conversation's real counts
  // (zeros for a fresh session, the persisted counts after a resume) and
  // asks the band for one re-render.
  if (agentId === null) {
    let waitLogged = false;
    const primeIdleLine = (): void => {
      void pinCore()
        .then(() => {
          requestIdleRefresh();
          try {
            services().uiInvalidate();
          } catch (err) {
            /* the bridge un-armed or the call is out of frame — the pending
             *  flag rides the next in-frame render dispatch instead */
            log.info(`widget invalidate skipped (bridge un-armed / out of frame): ${errText(err)}`);
          }
        })
        .catch((err: unknown) => {
          // the session ended while the store loaded: nothing to prime
          if (err instanceof state.SupersededError) {
            log.info(`widget: ${err.message}`);
            return;
          }
          // a large session loads for longer than one pin's budget: every
          // retry joins the same memoized load (no second fold), and the
          // first pin after it lands primes the line with the loaded counts
          if (err instanceof StoreLoadingError && live()) {
            if (!waitLogged) {
              waitLogged = true;
              log.info("widget: idle priming waits for the store load");
            }
            primeIdleLine();
            return;
          }
          // the fold's own failure reporting covers the storage side; this
          // names the priming loss where it was seen (the band draws no idle
          // line until a later pin)
          log.warn(`widget: idle priming failed: ${errText(err)}`);
        });
    };
    primeIdleLine();
  }

  const triggerRuns: TriggerRuns = {
    runObserver: async ({ signal, unobserved, maybeBuild }) => {
      await runObserver({
        core: await pinCore(),
        store: (await preparedCtx()).ctx,
        settings: settings(),
        unobserved: unobserved ?? [],
        splitAfter: observerSplitAfter(unobserved ?? []),
        familyObservations,
        familyClaims,
        signal,
        maybeBuild,
        widget,
        notify,
        isEnabled,
        flushLedger: async () => {
          await storage.ledger.flush();
        },
        dumps: dumps(),
      });
    },
    runBuilder: async ({ signal }) => {
      await runBuilder({
        core: await pinCore(),
        store: (await preparedCtx()).ctx,
        settings: settings(),
        signal,
        widget,
        scope: null,
        ensureReady: false,
        flushLedger: async () => {
          await storage.ledger.flush();
        },
        dumps: dumps(),
      });
    },
    runSelector: async ({ signal }) => {
      const todo = await makeTodoBridge({
        avtcTodoGetItems: () => services().avtcTodoGetItems(),
      });
      await runSelector({
        core: await pinCore(),
        store: (await preparedCtx()).ctx,
        settings: settings(),
        signal,
        widget,
        scope: null,
        notes: null,
        todo: todo === null ? null : todo.context,
        todoBridge: todo === null ? null : todo.bridge,
        readBranch: () => binding.branch() as never,
        flushLedger: async () => {
          await storage.ledger.flush();
        },
        dumps: dumps(),
      });
    },
  };

  const binding: ConversationBinding = {
    key,
    sessionId,
    agentId,
    settings,
    isEnabled,
    isPaused,
    pinCore,
    reprepareStore,
    /** The mid-session initial-prompt capture (pi's every-turn-end gate):
     *  a live session's first prompt arrives AFTER the session-start
     *  backfill, so the turn boundary is where oInitialPrompt lands and
     *  the one-shot goal extraction fires — before the Observer's trigger
     *  so the first user message is exclusively oInitialPrompt. */
    captureInitialPromptForTurn: async (): Promise<string | null> => {
      if (!isEnabled()) return null;
      const core = await pinCore();
      const ctx = (await preparedCtx()).ctx;
      const entries = groupRows(mirrorRows());
      const captured = captureInitialPrompt(core, ctx, entries, (verbatim) => {
        binding.launchGoalExtract(verbatim).catch((cause: unknown) => {
          services().log(`goal extract failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      });
      if (captured !== null) await storage.ledger.flush();
      return captured;
    },
    graph: () => pinnedGraph,
    graphStore: (): GraphStore => {
      if (pinnedStoreView === null) throw new Error(`binding ${key}: graphStore() before the first pin`);
      return pinnedStoreView;
    },
    observerFrontier: () => pinnedStoreView?.observerFrontier ?? null,
    observationCoverages: () => pinnedStoreView?.observationCoverages ?? null,
    branch: () => groupRows(branchRows()),
    leafId: () => {
      const entries = entriesForCache(key);
      return entries.length === 0 ? null : (entries[entries.length - 1] as SessionEntry).id;
    },
    widget,
    triggerDeps: (): TriggerHostDeps => ({
      key,
      settings: settings(),
      getLeafId: () => binding.leafId(),
      getBranch: () => binding.branch(),
      thinkingLevel: settings().defaultThinkingLevel,
      isEnabled,
      launchGuard: () => !state.isBootstrapBlocked(),
      cheapGateClean: () => !checkpointService().tripwires().evaluate(key).suspected,
      getObserverFrontier: () => binding.observerFrontier(),
      getObservationCoverages: () => binding.observationCoverages(),
      getOwnSummaries: () => ownSummariesFor(binding.graphStore()),
      pinCore: async () => {
        await pinCore();
      },
      runs: triggerRuns,
    }),
    compactionDeps: (extras: { rewindCheck: () => Promise<void> }): CompactionHookDeps => {
      const liveSettings = settings();
      const keepRecentTokensField = (liveSettings as { keepRecentTokens?: unknown }).keepRecentTokens;
      const aggregatedThinkingField = (liveSettings as { keptTailAggregatedThinking?: unknown })
        .keptTailAggregatedThinking;
      const injectedSummaryRowField = (liveSettings as { injectedSummaryRow?: unknown }).injectedSummaryRow;
      const compactionRuns: CompactionRuns = {
        runObserver: async ({ unobserved, signal, maybeBuild }) => {
          await runObserver({
            core: await pinCore(),
            store: (await preparedCtx()).ctx,
            settings: liveSettings,
            unobserved,
            splitAfter: observerSplitAfter(unobserved),
            familyObservations,
            familyClaims,
            signal,
            widget,
            notify,
            isEnabled,
            maybeBuild,
            flushLedger: async () => {
              await storage.ledger.flush();
            },
            dumps: dumps(),
          });
        },
        runBuilder: async ({ signal, scope, ensureReady }) => {
          await runBuilder({
            core: await pinCore(),
            store: (await preparedCtx()).ctx,
            settings: liveSettings,
            signal,
            widget,
            scope,
            ensureReady,
            flushLedger: async () => {
              await storage.ledger.flush();
            },
            dumps: dumps(),
          });
        },
        runSelector: async ({ signal, scope, notes }) => {
          const todo = await makeTodoBridge({
            avtcTodoGetItems: () => services().avtcTodoGetItems(),
          });
          await runSelector({
            core: await pinCore(),
            store: (await preparedCtx()).ctx,
            settings: liveSettings,
            signal,
            widget,
            scope,
            notes,
            todo: todo === null ? null : todo.context,
            todoBridge: todo === null ? null : todo.bridge,
            readBranch: () => binding.branch() as never,
            flushLedger: async () => {
              await storage.ledger.flush();
            },
            dumps: dumps(),
          });
        },
      };
      return {
        key,
        settings: liveSettings,
        getSettings: settings,
        isPaused,
        rewindCheck: extras.rewindCheck,
        // the run anchor: the fork base (the last content row before the
        // command zone) — records appended during the gate anchor there, so
        // a canceled + re-issued /compact (which side-branches the command
        // row) never orphans the run's records
        beginRunAnchor: () => {
          const anchor = compactionRunAnchorFrom(storage.mirror.arrivalOrder(), (u) => storage.mirror.rowByUuid(u));
          storage.runAnchor.current = anchor;
          return anchor;
        },
        endRunAnchor: () => {
          storage.runAnchor.current = null;
        },
        // the ported kept-tail budget: a settings field, the port default until
        // the live read carries it
        keepRecentTokens:
          typeof keepRecentTokensField === "number" ? keepRecentTokensField : PORT_KEEP_RECENT_TOKENS_DEFAULT,
        keptTailAggregatedThinking: aggregatedThinkingField === true, // off by default — the summary ships without the section
        injectedSummaryRow: injectedSummaryRowField === true, // display echo, default off
        getBranch: () => binding.branch(),
        getLeafId: () => binding.leafId(),
        getObserverFrontier: () => binding.observerFrontier(),
        getObservationCoverages: () => binding.observationCoverages(),
        pinCore: async () => {
          await pinCore();
        },
        getGraphStore: () => binding.graphStore(),
        runs: compactionRuns,
        persistSnapshot: async (details: unknown, compactionId: string, summaryText: string) => {
          // the snapshot's liveness anchor: the newest mirrored row (the
          // rows the render reflects); the branch leaf covers a fresh
          // conversation before any mirror row exists
          const marker = storage.mirror.tipUuid() ?? binding.leafId() ?? "";
          await persistSnapshotText(
            storage.fs,
            storage.dir,
            storage.ledger,
            compactionId,
            JSON.stringify(details),
            marker,
          );
          // the answered summary's exact text = the durable identity of
          // owl's own summary rows (the engine re-serves them as plain user
          // rows; only the recorded text tells them from native ones)
          storage.ledger.append("summary", { text: normalizeSummaryText(summaryText) }, marker);
          noteOwnSummary(binding.graphStore(), summaryText);
        },
        notify,
        log: (message: string) => {
          // dual-write: the engine's debug channel (the compaction
          // diagnostics surface) AND owl's own file log — the collector's
          // verification lines must be greppable from our log for support
          services().uiLog(`compaction: ${message}`, { to: "debug" });
          log.info(`compaction: ${message}`);
        },
        newCompactionId: newSnapshotId,
      };
    },
    commandDeps: (extras: {
      confirm: ConfirmFn;
      checkThenServe: (key: string) => Promise<void>;
      openViewer?: (title: string, text: string) => void;
    }): OwlCommandDeps => ({
      key,
      notify,
      confirm: extras.confirm,
      openViewer: extras.openViewer,
      // pi's command predicate: ENABLED ONLY (browse serves while
      // conflict-paused, rescan/status/reobserve gate on enabled — the
      // paused state is handled inside the bodies: status is paused-first,
      // browse serves the graph). The pause-aware closure above stays with
      // the trigger/compaction/reuse consumers.
      isEnabled: () => state.isOwlEnabled(),
      isBootstrapBlocked: () => state.isBootstrapBlocked(),
      getSettings: settings,
      checkThenServe: extras.checkThenServe,
      pinCore: async () => {
        await pinCore();
      },
      getGraphStore: () => binding.graphStore(),
      getLeafId: () => binding.leafId(),
      // pi's sessionManager.getBranch shape: the grouped messages PLUS
      // owl's observation coverage customs — the reobserve scan reads
      // coverage from the customs, so a messages-only view reads every
      // entry behind the frontier as one giant zero-observation hole
      getBranch: () => {
        const messages = binding.branch();
        if (resolvedCtx === null) return messages;
        const storeBranch = resolvedCtx.getBranch(binding.leafId());
        const customs = storeBranch.filter(
          (e) => e.type === "custom" && (e as { customType?: string }).customType === OBSERVATION_TYPE,
        );
        return customs.length === 0 ? messages : ([...messages, ...customs] as never[]);
      },
      // the reobserve scan's interval fallback: built lazily over the
      // mirror's full arrival order (the served branch may prune rows an
      // observation still names as a coverage endpoint)
      mirrorIndexOf: (() => {
        let index: Map<string, number> | null = null;
        return (uuid: string): number | null => {
          index ??= new Map(storage.mirror.arrivalOrder().map((u, i) => [u, i] as const));
          const pos = index.get(uuid);
          return pos === undefined ? null : pos;
        };
      })(),
      observerSplitAfter,
      resetGraphForRescan: () => {
        if (resolvedCtx === null || pinnedHandle === null) {
          throw new Error(`binding ${key}: resetGraphForRescan() before the first pin`);
        }
        pinnedHandle.store.resetGraphForRescan(resolvedCtx);
        setOwnSummaries(pinnedStoreView ?? binding.graphStore(), []); // a plain rescan re-observes the full live path
      },
      relaunchMaintenance: () => evaluateAndLaunch(binding.triggerDeps(), true),
      acquireForCompaction: () => acquireForCompaction(key),
      acquireOrSkipObserve: () => acquireOrSkip(key, "observe"),
      goalExtractSettled: () => goalExtractSettled(),
      runReuseRebuild: async (signal) => {
        const build = makeMaybeBuilder({
          ctx: makeTriggerCtx({
            key,
            getLeafId: () => binding.leafId(),
            getBranch: () => binding.branch(),
            thinkingLevel: null,
          }) as unknown as Parameters<typeof makeMaybeBuilder>[0]["ctx"],
          settings: settings(),
          signal,
          scope: { firstKeptEntryId: null },
          runBuilder: async () => {
            await triggerRuns.runBuilder({ signal });
          },
        });
        await runReuseRebuild({
          core: await pinCore(),
          store: (await preparedCtx()).ctx,
          settings: settings(),
          signal,
          widget,
          maybeBuild: build,
          isEnabled,
          flushLedger: async () => {
            await storage.ledger.flush();
          },
          headUserEntryId: () => {
            const firstUser = groupRows(mirrorRows()).find(
              (e) => e.type === "message" && (e as { message?: { role?: string } }).message?.role === "user",
            );
            return firstUser?.id ?? null;
          },
          recaptureInitialPrompt: async () => {
            if (!isEnabled()) return null;
            const core = await pinCore();
            const ctx = (await preparedCtx()).ctx;
            const captured = captureInitialPrompt(core, ctx, groupRows(mirrorRows()), () => {});
            if (captured !== null) await storage.ledger.flush();
            return captured;
          },
          fireGoalExtract: (verbatim: string) => {
            binding.launchGoalExtract(verbatim).catch((cause: unknown) => {
              services().log(`goal extract failed: ${cause instanceof Error ? cause.message : String(cause)}`);
            });
          },
        });
      },
      runObserver: async ({ unobserved, signal, maybeBuild, flushLedger, batchWindow, splitAfter }) => {
        await runObserver({
          core: await pinCore(),
          store: (await preparedCtx()).ctx,
          settings: settings(),
          unobserved,
          splitAfter: splitAfter ?? observerSplitAfter(unobserved),
          signal,
          widget,
          notify,
          isEnabled,
          maybeBuild,
          flushLedger,
          batchWindow,
          dumps: dumps(),
        });
      },
      runBuilder: async ({ signal }) => {
        await triggerRuns.runBuilder({ signal });
      },
      serveStatusReport: async () => {
        await pinCore();
        const view = binding.graphStore();
        const report = await serveStatusReport({
          enabled: state.isOwlEnabled(),
          settings: { ...settings(), ignoreConflicts: state.isOwlIgnoreConflicts() },
          graph: binding.graph(),
          selectedTreeNodes: view.selectedTree?.nodes ?? null,
          session: {
            // pi's readSessionBounds: the branch's FIRST entry is the
            // conversation's birth — survives --resume (a process-start
            // clock reset would otherwise show "Session 00:00:03" right
            // after one)
            sessionStartMs: sessionStartMsFromBranch(
              binding.branch(),
              state.registry.get(key)?.createdAt ?? Date.now(),
            ),
            compactionCount: compactionCountOf(view),
          },
          usageLedger: view.usageLedger,
          lastCompactionLedger: view.lastCompactionLedger,
        });
        // the over-cap bootstrap block: the pi-verbatim body stays untouched;
        // the port appends the ladder hint with the exact manual command
        const blocked = state.isOwlEnabled() ? state.getBootstrapBlockedCommand() : null;
        return blocked === null
          ? report
          : `${report}

Paused — history bootstrap pending. The transcript exceeds the whole-read
cap and the history has not been backfilled. To resolve:
1. open the session on a CLI surface (the bootstrap runs automatically);
2. or run the helper by hand:
     ${blocked}
3. or turn session-owl off (enabled in /owl-settings).`;
      },
    }),
    launchGoalExtract: async (verbatim: string) => {
      // SYNC acquire before the first await: the capture's same-queue boundary
      // evaluation sees the holder and SKIPs (the goal-first sequencing rule).
      // Null = a holder already exists → run under its authority (never wait —
      // a rescan flow holding that holder awaits the extraction's settle).
      const lock = acquireForExtract(key);
      await runGoalExtract({
        core: await pinCore(),
        store: (await preparedCtx()).ctx,
        settings: settings(),
        widget,
        verbatimText: verbatim,
        completer,
        dumps: dumps(),
        lock,
        flushLedger: async () => {
          await storage.ledger.flush();
        },
      });
    },
    dispose: () => {
      bindings.delete(key);
    },
  };

  bindings.set(key, binding);
  return binding;
}

/** Drop one conversation's binding (its dispose path). */
export function releaseBinding(key: string): boolean {
  return bindings.delete(key);
}

/** Drop every binding (the session-end teardown — nothing outlives the
 *  session, matching releaseAllCaptures/releaseAllSessionStorage). */
export function releaseAllBindings(): void {
  bindings.clear();
}

// ---- helpers ---------------------------------------------------------------

/** The theme seam the widget renders with: the band's own compose layer
 *  owns the visual; the stored line stays theme-neutral text. */
const PLAIN_THEME = {
  fg: (_color: string, text: string) => text,
};
