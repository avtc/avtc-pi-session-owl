// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The Claude StoreContext: the pi contract (appendEntry / getLeafId /
// getBranch) over owl's own ledger + mirror. The core's GraphStore runs
// byte-identical on top; this adapter is the only thing that changed.
//
// SYNC MODEL: pi's getBranch is synchronous, and the fold needs async file
// reads — so the fold is prepared ONCE per load (prepareStoreContext) and
// getBranch serves from in-memory state: the flushed fold cached at prepare
// + the ledger's buffered records (pi's session log shows just-appended
// entries the same way). Rows come from the mirror's in-memory index (the
// live session) or the sweep (a restart).
//
// BRANCH = LIVE PATH: getBranch(leafId) walks parentUuid from the leaf
// through the row index (a linear arrival-order fallback covers resumed
// sessions whose edges are still inferred). Owl records interleave
// immediately AFTER their marker row's entry — a record whose marker row is
// not on the branch is skipped, which IS the marker-liveness rule. The
// liveness PRIMITIVE isMarkerLive(uuid) answers branch membership; until the
// layered detection lands, the branch is the full arrival order (the
// fresh-session truth).
//
// ENTRY MAPPING (the shapes the core fold consumes):
//   rows        -> {type:"custom", id:<uuid>, customType:"session-owl.row"} (inert; supplies entry ids)
//   observation/graph_delta/usage/selection/rescan -> {type:"custom", customType:<pi type>, data:<payload>}
//   snapshot    -> ONE {type:"compaction", details} for the newest live snapshot (single or parts)
//   CHECK/lineage are fold metadata, never entries.

import { log } from "../../core/src/log.js";
import {
  GRAPH_DELTA_TYPE,
  OBSERVATION_TYPE,
  RESCAN_TYPE,
  SELECTION_TYPE,
  USAGE_TYPE,
} from "../../core/src/store/codecs.js";
import type {
  StoreCompactionEntry,
  StoreContext,
  StoreCustomEntry,
  StoreEntry,
} from "../../core/src/store/graph-store.js";
import { groupRows } from "../capture/grouper.js";
import { userTextOf } from "../compaction/floor.js";
import type { FsAdapter } from "./fs-adapter.js";
import {
  compareFoldOrder,
  foldLedger,
  type LedgerRecord,
  LedgerWriter,
  type LivePredicate,
  newestLiveCheck,
  quarantineAfterLastLiveCheck,
  recordIdOf,
} from "./ledger.js";
import { type MirroredRow, MirrorWriter, type SweepResult, sweepMirror } from "./mirror.js";
import { type PartsDir, resolveLoadSnapshot } from "./snapshot.js";
import { normalizeSummaryText, SUMMARY_RECORD_TYPE } from "./summary-identity.js";

export type { SessionMarker } from "./session-marker.js";
export { SESSION_MARKER_FILENAME } from "./session-marker.js";

/** The row custom type the port's branch entries carry (inert to the fold). */
export const ROW_TYPE = "session-owl.row";

/** A fork's inherited records: its ancestors' records through the fork
 *  point, the directory each one's snapshot parts live in (the
 *  conversation that wrote it), and the ancestors' row arrival order the
 *  records are placed by (served rows or not). */
export interface InheritedRecords {
  records: readonly LedgerRecord[];
  partsDirOf(record: LedgerRecord): string;
  arrival: readonly string[];
}

/** Merge two fold-ordered record lists into one (an own record that repeats
 *  an inherited identity is dropped — the inherited copy stands). */
function mergeFoldOrder(
  inherited: readonly LedgerRecord[],
  own: readonly LedgerRecord[],
  inheritedIds: ReadonlySet<string>,
): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  let i = 0;
  let j = 0;
  while (i < inherited.length || j < own.length) {
    const a = inherited[i];
    const b = own[j];
    if (b !== undefined && inheritedIds.has(recordIdOf(b))) {
      j += 1;
      continue;
    }
    if (a !== undefined && (b === undefined || compareFoldOrder(a, b) <= 0)) {
      out.push(a);
      i += 1;
    } else if (b !== undefined) {
      out.push(b);
      j += 1;
    }
  }
  return out;
}

/** The compaction run's record anchor holder. Set for the duration of a
 *  compaction run (the hook's begin/end seam): every non-observation record
 *  appended while `current` is set anchors — liveness AND order — at that
 *  row instead of the live tip. Shared across re-derived prepared contexts
 *  (both load lanes construct their context over the SAME holder), so a
 *  mid-run re-fold never drops the anchor. */
export interface RunAnchorHolder {
  current: string | null;
}

/** Whether a mirrored row belongs to the COMMAND ZONE: rows the engine
 *  side-branches when a command is canceled and re-issued (the slash-command
 *  echo, its caveat wrapper, the command-name/stdout wrappers) plus rows
 *  with no recognizable message shape. A record anchored at one of these
 *  dies with the command. Unrecognized shapes count as command zone — the
 *  anchor walk then errs BACKWARD (an older, stable row), never forward. */
export function isCommandZoneRow(m: MirroredRow): boolean {
  const r = m.row as { message?: { isMeta?: unknown; content?: unknown }; door?: unknown } | null | undefined;
  if (typeof r?.message !== "object" || r.message === null) return true;
  if (r.message.isMeta === true) return true;
  if (r.door === "command") return true;
  const content = r.message.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? String(
            (
              content.find((p) => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text") as
                | { text?: unknown }
                | undefined
            )?.text ?? "",
          )
        : "";
  return text.startsWith("/") || text.startsWith("<command-") || text.startsWith("<local-command");
}

/** The run anchor for a mirror: the last NON-command-zone row in arrival
 *  order — the fork base the engine re-bases the next command at, present on
 *  every branch variant through it. Null when the mirror holds only
 *  command-zone rows (degenerate) or is empty. */
export function compactionRunAnchorFrom(
  arrival: readonly string[],
  rowOf: (uuid: string) => MirroredRow | undefined,
): string | null {
  for (let i = arrival.length - 1; i >= 0; i -= 1) {
    const uuid = arrival[i];
    if (uuid === undefined) continue;
    const m = rowOf(uuid);
    if (m === undefined) continue;
    if (!isCommandZoneRow(m)) return uuid;
  }
  return null;
}

const KIND_TO_TYPE: Record<string, string> = {
  observation: OBSERVATION_TYPE,
  graph_delta: GRAPH_DELTA_TYPE,
  usage: USAGE_TYPE,
  selection: SELECTION_TYPE,
  rescan: RESCAN_TYPE,
  summary: SUMMARY_RECORD_TYPE,
};
const TYPE_TO_KIND: Record<string, string> = Object.fromEntries(Object.entries(KIND_TO_TYPE).map(([k, t]) => [t, k]));

function rowEntry(uuid: string): StoreCustomEntry {
  return { type: "custom", id: uuid, customType: ROW_TYPE, data: { uuid } };
}

/** Trace helper: delta op summary ("type:id|type:id"). */
function payloadOf(data: unknown): string {
  const p = data as {
    deltas?: Array<{ type?: string; id?: string; nodeId?: string }>;
    delta?: { type?: string; id?: string; nodeId?: string };
  };
  const list = p.deltas ?? (p.delta !== undefined ? [p.delta] : []);
  return list.map((d) => `${String(d.type)}:${String(d.id ?? d.nodeId ?? "")}`).join("|");
}

// ---- branch building (pure, in-memory) ------------------------------------------

/** Interleave the record entries after their ORDER row (`at` — the write
 *  tip, pi's append position) along the branch; LIVENESS is decided by the
 *  `marker` row (a record whose marker is off-branch is skipped). The split
 *  keeps a backward-covering re-observe AFTER an earlier rescan (pi's log
 *  order) while a rewind still drops it by its marker. `onSkip` reports the
 *  two silent drop points (marker off-branch / `at` off-branch) once per
 *  record per prepared context — the trace seam for the skip forensics. */
/** The branch fold: rows in serve order, records placed at their `at` rows.
 *  A record whose marker or `at` row is off the served branch RIDES the fold
 *  (appended after the branch rows, one informational trace per context) —
 *  the fold NEVER drops a record: memory survives every serve, and drops
 *  happen only through the logged verdict paths (the blind-window
 *  quarantine and the detection refolds). */
function buildBranch(
  branch: readonly string[],
  records: readonly LedgerRecord[],
  snapshot: { details: unknown; record: LedgerRecord } | null,
  arrival: readonly string[],
  onRide?: (r: LedgerRecord, reason: "marker" | "at") => void,
): StoreEntry[] {
  const rowsInBranch = new Set(branch);
  // The anchor's rank in the mirror's arrival: resolves even when the anchor
  // row is NOT on the served branch (a side-branch sibling — the shape a
  // night of aborted compactions/restarts leaves behind). Consumers read a
  // record's position as TIME (the snapshot replay horizon), so such a
  // record keeps its arrival position instead of riding the tail — a
  // tail-riding snapshot outranks every record that truly followed it.
  const arrivalRank = new Map<string, number>();
  arrival.forEach((u, i) => {
    arrivalRank.set(u, i);
  });
  const byAtRow = new Map<string, StoreEntry[]>();
  const anchoredOff = new Map<number, StoreEntry[]>(); // arrived anchor, off-serve
  const seedFirst: StoreEntry[] = []; // records written at the pre-rows origin
  const riding: StoreEntry[] = []; // anchor never arrived — kept, appended
  const seenRecordIds = new Set<string>(); // once each across fold ∪ live views
  for (const r of records) {
    if (r.kind === "CHECK" || r.kind === "lineage") continue;
    const recordId = `${r.producerId}:${r.seq}`;
    if (seenRecordIds.has(recordId)) continue; // the re-fold overlap corner
    seenRecordIds.add(recordId);
    // "seed" is the pre-rows write tip (a record persisted while the mirror
    // was still empty — e.g. the nGoal seed at session start), not a row
    // uuid: it is always on-branch and lands BEFORE every row
    const onBranch = r.marker === "seed" || rowsInBranch.has(r.marker);
    if (r.kind === "snapshot" || r.kind === "SNAPSHOT_PARTS") {
      if (snapshot !== null && r === snapshot.record) {
        const entry: StoreCompactionEntry = {
          type: "compaction",
          id: `${r.producerId}:${r.seq}`,
          details: snapshot.details,
        };
        if (r.at === "seed") seedFirst.push(entry);
        else
          place(
            byAtRow,
            anchoredOff,
            riding,
            r.at,
            entry,
            rowsInBranch,
            arrivalRank,
            onBranch ? onRide?.bind(null, r) : undefined,
          );
      }
      continue;
    }
    const customType = KIND_TO_TYPE[r.kind];
    if (customType === undefined) continue;
    const entry: StoreCustomEntry = { type: "custom", id: `${r.producerId}:${r.seq}`, customType, data: r.payload };
    if (!onBranch) onRide?.(r, "marker");
    if (r.at === "seed") seedFirst.push(entry);
    else
      place(
        byAtRow,
        anchoredOff,
        riding,
        r.at,
        entry,
        rowsInBranch,
        arrivalRank,
        onBranch ? onRide?.bind(null, r) : undefined,
      );
  }
  const entries: StoreEntry[] = [...seedFirst];
  // one walk: served rows in branch order, the off-serve anchored records
  // merged in at their anchor's arrival rank (after the row itself when the
  // anchor is served — the interleave's "immediately after the at row")
  const offRanks = [...anchoredOff.keys()].sort((a, b) => a - b);
  const drainOff = (rank: number, eq: boolean): void => {
    while (oi < offRanks.length) {
      const k = offRanks[oi];
      if (k === undefined || (eq ? k !== rank : k >= rank)) break;
      entries.push(...(anchoredOff.get(k) ?? []));
      oi += 1;
    }
  };
  let oi = 0;
  for (const uuid of branch) {
    const rank = arrivalRank.get(uuid);
    if (rank !== undefined) drainOff(rank, false);
    entries.push(rowEntry(uuid));
    for (const e of byAtRow.get(uuid) ?? []) entries.push(e);
    if (rank !== undefined) drainOff(rank, true);
  }
  for (; oi < offRanks.length; oi += 1) entries.push(...(anchoredOff.get(offRanks[oi]) ?? []));
  entries.push(...riding);
  return entries;
}

function place(
  byAtRow: Map<string, StoreEntry[]>,
  anchoredOff: Map<number, StoreEntry[]>,
  riding: StoreEntry[],
  at: string,
  entry: StoreEntry,
  rowsInBranch: Set<string>,
  arrivalRank: ReadonlyMap<string, number>,
  onAtRide?: (reason: "at") => void,
): void {
  const rank = arrivalRank.get(at);
  if (rank === undefined) {
    riding.push(entry); // the anchor never arrived — appended, verdicts decide
    onAtRide?.("at");
    return;
  }
  if (rowsInBranch.has(at)) {
    const list = byAtRow.get(at) ?? [];
    list.push(entry);
    byAtRow.set(at, list);
    return;
  }
  const list = anchoredOff.get(rank) ?? [];
  list.push(entry);
  anchoredOff.set(rank, list);
}

/** The branch for a leaf: the SERVED branch (the parent chain plus the
 *  rows attached to it one level deep — the engine's parallel-tool results),
 *  or the linear fallback. */
export function branchForLeaf(mirror: MirrorWriter, leafId: string | null): string[] {
  if (leafId !== null) {
    const served = mirror.servedBranch(leafId);
    if (served !== null) return served;
  }
  return mirror.arrivalOrder();
}

// ---- the prepared context --------------------------------------------------------

export interface PreparedContext {
  ctx: StoreContext;
  /** The records the next getBranch serves (flushed fold + buffered); `own`
   *  is the conversation's own share of them (a fork's base excluded). */
  recordsRef: { flushed: LedgerRecord[]; own: LedgerRecord[]; quarantinedDropped: number };
  /** The marker-liveness primitive over the CURRENT branch. */
  isMarkerLive: LivePredicate;
  /** The last served branch (uuid order). */
  lastBranch(): string[];
  /** The branch this context serves through `leafId` (the live-branch
   *  override applied), ending at the leaf; null when the leaf is not on it.
   *  Read-only: the last served branch is untouched. */
  branchThrough(leafId: string): string[] | null;
  /** The reconciliation's live-branch override: after a detected rewind the
   *  served branch is the detected live path (the mirror's own edges may be
   *  inferred/absent — the platform append envelope carries no parentUuid);
   *  the dead set keeps the growth slice from leaking dead-tail rows back
   *  (they can arrive AFTER the anchor in the rewind-while-absent shape);
   *  null clears both (the mirror chain/arrival rules apply again). */
  setLiveBranch(uuids: readonly string[] | null, dead?: ReadonlySet<string>): void;
  /** Re-fold + re-resolve (call at every load — the ctxFactory pattern).
   *  `isLive` overrides the constructed predicate for this re-fold (the
   *  rewind reconciliation feeds the detected live set; the default is the
   *  constructed one). */
  refresh(isLive?: LivePredicate): Promise<void>;
  /** The newest LIVE snapshot this context resolved (its decoded details);
   *  null before the first owl-answered compaction. The restore source for
   *  host-side per-store state that rides the snapshot (the compaction
   *  counter) — liveness-resolved, so a rewind serves the older snapshot's
   *  value together with its graph. */
  resolvedSnapshot(): { details: unknown } | null;
  /** The row arrival order this context places its records by (a fork's:
   *  its ancestors' arrival ahead of its own rows) — the placement axis a
   *  fork cut from this context inherits. */
  arrivalOrder(): string[];
  /** The compaction run anchor holder this context appends under (shared
   *  across re-derivations when the wiring passes one storage-level holder). */
  runAnchor: RunAnchorHolder;
}

/**
 * Build the StoreContext over a mirror row index. The flushed fold is
 * snapshotted here (async) and served synchronously afterwards; live appends
 * flow through the ledger's buffer. `isLive` defaults to all-live (the
 * fresh-session truth; the layered detection supersedes it).
 */
export async function prepareStoreContext(
  fs: FsAdapter,
  dir: string,
  ledger: LedgerWriter,
  mirror: MirrorWriter,
  opts: {
    isLive?: LivePredicate;
    clock?: () => number;
    /** Heal restated lineage storage (the rewrite runs through the process
     *  seam; NEVER throws — done:false keeps loading from the redundant
     *  files and a later load retries). Absent: restatements are tolerated
     *  in memory (the fold is last-wins either way) and only logged. */
    healLedger?: () => Promise<{ done: boolean; restatedEdges?: number; uniqueEdges?: number }>;
    /** The compaction run anchor holder (marker + order for non-observation
     *  appends while a run is in flight). Shared when the wiring passes the
     *  storage-level holder — every re-derived context of the conversation
     *  appends under the same anchor. Absent: this context anchors at the
     *  live tip (the non-run behavior). */
    runAnchor?: RunAnchorHolder;
    /** A fork's inherited records, served together with its own fold. */
    inherited?: InheritedRecords;
  } = {},
): Promise<PreparedContext> {
  const isLive = opts.isLive ?? (() => true);
  const runAnchor: RunAnchorHolder = opts.runAnchor ?? { current: null };
  const inherited = opts.inherited ?? null;
  const inheritedRecords = inherited === null ? [] : [...inherited.records].sort(compareFoldOrder);
  const inheritedIds = new Set(inheritedRecords.map(recordIdOf));
  const partsDir: PartsDir =
    inherited === null ? dir : (r: LedgerRecord) => (inheritedIds.has(recordIdOf(r)) ? inherited.partsDirOf(r) : dir);
  // The placement axis: a record lands at its `at` row's arrival rank even
  // when that row is off the served branch (a canceled command's echo, a
  // rewound tail). A fork's mirror holds only its base's SERVED rows, so the
  // rows an inherited record anchors at off-branch rank by the ancestors'
  // arrival — the fork places every inherited record where its parent does,
  // and replays the same op sequence over the same snapshot.
  const inheritedArrival = inherited?.arrival ?? [];
  const inheritedArrivalSet = new Set(inheritedArrival);
  const arrivalOrder = (): string[] => {
    const own = mirror.arrivalOrder();
    if (inherited === null) return own;
    return [...inheritedArrival, ...own.filter((uuid) => !inheritedArrivalSet.has(uuid))];
  };
  let snapshot: { details: unknown; record: LedgerRecord } | null = null;
  let flushed: LedgerRecord[] = [];
  /** The conversation's own share of `flushed` (a fork's base excluded). */
  let ownFlushed: LedgerRecord[] = [];
  let droppedCount = 0;
  // The blind-window DROPS this context has already decided (the start
  // fold's crash window + every detection refold's verdict), sticky for the
  // context's life: a detection verdict must not resurrect at the next
  // swap. Ordinary swap re-folds do NOT evaluate the window themselves —
  // durable in-process stage writes are visible again on every re-fold
  // (write-through makes them current-process writes from the moment they
  // exist), and only already-decided drops stay out. Records the design
  // re-derives (observations) arrive as fresh verdicts after a detection.
  const blindDropped = new Set<string>();
  // The ride trace: a record whose marker or `at` row is off the served
  // branch RIDES the fold (kept — verdicts decide drops, never the fold);
  // logged ONCE per prepared context at info level — getBranch runs on every
  // render, dedup keeps the trace to the first sighting.
  const reportedRides = new Set<string>();
  let reportedRestatements = false;
  const reportRide = (r: LedgerRecord, reason: "marker" | "at"): void => {
    const id = recordIdOf(r);
    if (reportedRides.has(id)) return;
    reportedRides.add(id);
    rideCount += 1;
    if (rideCount > RIDE_LOG_LIMIT) return; // counted, not logged line-by-line
    const row = String(r[reason]);
    log.info(
      `branch-keep: record ${id} (${r.kind}) rides the fold — ${reason} row ${row} not on the served branch ` +
        `(${lastBranch.length}/${mirror.arrivalOrder().length} rows served); a verdict decides, the fold never drops` +
        (rideCount === RIDE_LOG_LIMIT ? " — further rides this context are counted silently" : ""),
    );
  };
  let rideCount = 0;
  const RIDE_LOG_LIMIT = 10;
  const refresh = async (override?: LivePredicate): Promise<void> => {
    const live = override ?? isLive;
    let fold = await foldLedger(fs, dir, { stopOnRestatement: opts.healLedger !== undefined });
    if (fold.lineageRestatements > 0 || fold.overCapFiles > 0) {
      if (opts.healLedger !== undefined) {
        // one heal attempt per refresh: a legitimate stream states each
        // lineage uuid exactly once, so a restatement is storage damage —
        // and a batch over the read cap is invisible damage only the Node
        // seam can read; stop early, rewrite through the seam, re-read
        let report: { done: boolean; restatedEdges?: number; uniqueEdges?: number } | null = null;
        try {
          report = await opts.healLedger();
        } catch (err) {
          log.warn(
            `ledger heal seam threw (loading the redundant stream): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (report?.done) {
          log.info(
            `ledger healed: ${report.restatedEdges ?? "?"} restated edge(s) folded to ${report.uniqueEdges ?? "?"} unique — re-reading`,
          );
        } else {
          log.warn("ledger heal unavailable — loading the redundant stream in memory (a later load retries)");
        }
        fold = await foldLedger(fs, dir); // full read: healed files, or the redundant originals
      } else if (!reportedRestatements) {
        reportedRestatements = true;
        if (fold.lineageRestatements > 0) {
          log.info(
            `ledger fold: ${fold.lineageRestatements} restated lineage edge(s) — no heal seam on this surface; the fold is last-wins in memory`,
          );
        }
        if (fold.overCapFiles > 0) {
          log.info(
            `ledger fold: ${fold.overCapFiles} batch(es) over the read cap — no heal seam on this surface; their records stay unread this load`,
          );
        }
      }
    }
    let records = fold.records;
    let freshDrops = 0;
    if (override !== undefined) {
      const q = quarantineAfterLastLiveCheck(records, live);
      for (const r of q.dropped) {
        const id = recordIdOf(r);
        if (!blindDropped.has(id)) {
          blindDropped.add(id);
          freshDrops += 1;
        }
      }
      records = q.kept;
    }
    const kept = records.filter((r) => !blindDropped.has(recordIdOf(r)));
    if (freshDrops > 0) {
      log.info(
        `blind-window quarantine: ${freshDrops} record(s) past the last live CHECK dropped (fold=${fold.records.length} kept=${kept.length})`,
      );
    }
    // a fork's inherited records are a frozen cut of its ancestors: never
    // quarantined here, merged into the served order with the own fold
    flushed = inheritedRecords.length === 0 ? kept : mergeFoldOrder(inheritedRecords, kept, inheritedIds);
    ownFlushed = inheritedRecords.length === 0 ? kept : kept.filter((r) => !inheritedIds.has(recordIdOf(r)));
    // the fold-level view: how many records the blind set keeps out of THIS
    // fold (sticky across refreshes — construction drops count from the start)
    droppedCount = fold.records.length - kept.length;
    ledger.dropWrittenForRefold(); // the disk read re-claimed them (liveRecords shrinks to buffer)
    // the branch axis the loader's replay walks (a record lands at its `at`
    // row's position — the fold's write-time order diverges from it exactly
    // in the damaged-fold shape the consistent resolution guards against)
    const branch = branchForLeaf(mirror, mirror.tipUuid());
    const branchRows = branch
      .map((uuid) => mirror.rowByUuid(uuid)?.row)
      .filter(
        (row): row is NonNullable<typeof row> => row !== undefined,
      ) as unknown as import("../capture/grouper.js").ClaudeRow[];
    const branchEntries = groupRows(branchRows);
    const witnesses = new Set<string>();
    for (const entry of branchEntries) {
      const text = userTextOf(entry);
      if (text !== null && text.length > 0) witnesses.add(normalizeSummaryText(text));
    }
    snapshot = await resolveLoadSnapshot(fs, partsDir, flushed, live, witnesses);
  };
  // the context-construction fold keeps every record: process start has no
  // transcript, so no liveness predicate exists yet — evaluating the blind
  // window here (with the all-live default) would drop every record ordered
  // after the last CHECK, amputating live persisted work (mid-gate stage
  // writes, snapshots) on every plain resume. Liveness verdicts belong to
  // the detection refolds (the rewind reconciliation feeds the detected
  // live set, process-start checkpoint included); off-branch records are
  // dropped per-record by the marker/`at` branch axis until then
  await refresh();
  let lastBranch: string[] = mirror.arrivalOrder();
  // membership mirror of lastBranch: the CHECK/snapshot resolution asks
  // per record, so a linear scan is O(branch) per record at fold time —
  // the Set answers O(1). Rebuilt at every assignment via setLastBranch.
  let lastBranchSet = new Set<string>(lastBranch);
  const setLastBranch = (v: string[]): void => {
    lastBranch = v;
    lastBranchSet = new Set(v);
  };
  // The append pipeline buffers: nothing reaches a file on append. Durability
  // is coalesced to the study's unit boundaries (the observer's every-N-chunk
  // checkpoints, builder/selector run end, checkpoint/turn/session boundaries).
  // Failure keeps the buffer (flush restores its tail) for the next flush.
  let liveBranchOverride: string[] | null = null;
  let liveBranchDead: ReadonlySet<string> = new Set();
  /** The branch served for a leaf: the reconciliation's live path PLUS every
   *  row observed after its anchor (post-divergence arrivals serve — the
   *  branch grows, it never freezes) minus the DEAD set (a dead-tail row that
   *  arrived after the anchor must not leak back in); without an override,
   *  the mirror's branch for the leaf. */
  const servedOrder = (leafId: string | null): string[] => {
    if (liveBranchOverride === null) return branchForLeaf(mirror, leafId);
    const arrival = mirror.arrivalOrder();
    const anchorIdx = arrival.indexOf(liveBranchOverride[liveBranchOverride.length - 1] ?? "");
    const inOverride = new Set(liveBranchOverride);
    const after =
      anchorIdx >= 0 ? arrival.slice(anchorIdx + 1).filter((u) => !inOverride.has(u) && !liveBranchDead.has(u)) : [];
    return [...liveBranchOverride, ...after];
  };
  const ctx: StoreContext = {
    appendEntry(customType: string, data: unknown): void {
      if (customType === OBSERVATION_TYPE) {
        const marker = (data as { coversUpToId?: unknown } | null)?.coversUpToId;
        if (typeof marker !== "string") {
          throw new Error("session-owl: observation record missing coversUpToId");
        }
        // the ids-drill shortcut: resolve the covered range's mirror batches
        // (flushed rows only — unflushed/adopted rows carry no ref) onto the
        // observation record, so a cold ids drill reads exactly the covering
        // batches without the sweep
        const coversFrom = (data as { coversFromId?: unknown }).coversFromId;
        if (typeof coversFrom === "string") {
          const covered = mirror.arrivalSlice(coversFrom, marker); // one walk
          if (covered !== null) {
            const refs = new Map<string, { producer: string; seq: number }>();
            for (const uuid of covered) {
              const ref = mirror.batchRefFor(uuid);
              if (ref !== null) refs.set(`${ref.producer}:${ref.seq}`, ref);
            }
            if (refs.size > 0) ledger.refsForNextObservation([...refs.values()]);
          }
        }
        // liveness = the covered range's END row; order = the write tip
        ledger.append("observation", data, marker, mirror.tipUuid() ?? marker);
        return;
      }
      const kind = TYPE_TO_KIND[customType];
      if (kind === undefined) {
        throw new Error(`session-owl: unmapped custom entry type ${customType}`);
      }
      if (kind === "graph_delta") {
        const p = payloadOf(data);
        log.info(`append Δ store=${dir.slice(-14)} ops=${p}`);
      }
      // every other record's LIVENESS rides the compaction run's anchor
      // while a run is in flight (the fork base — the last content row
      // before the command zone, immune to command cancel/re-issue
      // side-branching); its ORDER keeps the write tip — the run's records
      // then interleave at their true write position, and when the tip row
      // goes off-branch they RIDE the fold's tail in write order (ts,
      // producer, seq), after everything they could depend on. Anchoring
      // order at the fork base instead would apply run records BEFORE the
      // late-riding records their mutations target.
      const marker = runAnchor.current ?? mirror.tipUuid() ?? "seed";
      const at = mirror.tipUuid() ?? marker;
      ledger.append(kind as LedgerRecord["kind"], data, marker, at);
    },
    getLeafId(): string | null {
      return mirror.tipUuid();
    },
    getBranch(leafId: string | null): StoreEntry[] {
      setLastBranch(servedOrder(leafId));
      const records = [...flushed, ...ledger.liveRecords()];
      return buildBranch(lastBranch, records, snapshot, arrivalOrder(), reportRide);
    },
  };
  // The core's swap re-fold hook (duck-typed at the swap site — the
  // vendored StoreContext type stays byte-identical): a context served
  // again after records flushed past its construction-time fold MUST
  // re-fold first, or the reload builds the graph over a stale record
  // view (an empty past).
  Object.assign(ctx, { refresh });

  return {
    ctx,
    recordsRef: {
      get flushed() {
        return flushed;
      },
      get own() {
        return ownFlushed;
      },
      get quarantinedDropped() {
        return droppedCount;
      },
    },
    isMarkerLive: (uuid: string) => lastBranchSet.has(uuid),
    runAnchor,
    lastBranch: () => lastBranch,
    branchThrough: (leafId: string) => {
      const order = servedOrder(leafId);
      const at = order.indexOf(leafId);
      return at < 0 ? null : order.slice(0, at + 1);
    },
    setLiveBranch: (uuids: readonly string[] | null, dead?: ReadonlySet<string>) => {
      liveBranchOverride = uuids === null ? null : [...uuids];
      liveBranchDead = dead ?? new Set();
      if (liveBranchOverride !== null) setLastBranch(liveBranchOverride);
    },
    /** Re-fold + re-resolve (call at every load — the ctxFactory pattern). */
    refresh,
    resolvedSnapshot: () => (snapshot === null ? null : { details: snapshot.details }),
    arrivalOrder,
  };
}

/** The one-time sweep (first recall after resume; live sessions never). */
export function sweepSession(fs: FsAdapter, dir: string): Promise<SweepResult> {
  return sweepMirror(fs, dir);
}

export type { LedgerRecord, LivePredicate, MirroredRow, SweepResult };
// re-exports for the session-storage assembly (the capture wiring)
export { foldLedger, LedgerWriter, MirrorWriter, newestLiveCheck };
