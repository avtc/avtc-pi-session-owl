// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The view a graph load folds over. The served entries carry the ledger
// records' own payload objects: the conversation's record cache holds them,
// and a fork's base cut from that cache holds the very same objects. The
// fold adopts some of them into the graph as they are — a snapshot's node
// lists become the nodes' own childNodeIds/observationIds arrays, and a
// record_observation met before its observation entry becomes the graph's
// observation object. Every later mutation of the graph would then write
// through into the record and into every other graph folded from it (a
// fork's Builder moving a node into an inherited container lands in the
// parent's resident graph too). The view hands each load its own copies of
// exactly those payloads; every other entry is served as it is.

import { GRAPH_DELTA_TYPE } from "../../core/src/store/codecs.js";
import type { StoreContext, StoreEntry } from "../../core/src/store/graph-store.js";

/** A deep copy of a JSON payload (records are JSON on disk and in memory). */
function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A record_observation delta with its own observation object; any other
 *  delta as it is (its fields are copied by value into the graph). */
function ownedDelta(delta: unknown): unknown {
  if (typeof delta !== "object" || delta === null) return delta;
  const d = delta as { type?: unknown; obs?: unknown };
  if (d.type !== "record_observation" || typeof d.obs !== "object" || d.obs === null) return delta;
  return { ...d, obs: copyJson(d.obs) };
}

function ownedGraphDelta(data: unknown): unknown {
  if (typeof data !== "object" || data === null) return data;
  const p = data as { deltas?: unknown; delta?: unknown };
  return {
    ...p,
    ...(Array.isArray(p.deltas) ? { deltas: p.deltas.map(ownedDelta) } : {}),
    ...(p.delta !== undefined ? { delta: ownedDelta(p.delta) } : {}),
  };
}

function ownedEntry(entry: StoreEntry): StoreEntry {
  if (entry.type === "compaction") {
    return entry.details === undefined ? entry : { ...entry, details: copyJson(entry.details) };
  }
  if (entry.customType === GRAPH_DELTA_TYPE) return { ...entry, data: ownedGraphDelta(entry.data) };
  return entry;
}

/** The context a load folds over: `ctx`'s branch with the payloads the fold
 *  adopts copied, so the loaded graph owns all of its state. */
export function loadViewOf(ctx: StoreContext): StoreContext {
  return {
    appendEntry: (customType, data) => ctx.appendEntry(customType, data),
    getLeafId: () => ctx.getLeafId(),
    getBranch: (leafId) => ctx.getBranch(leafId).map(ownedEntry),
  };
}
