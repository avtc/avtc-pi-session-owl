// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The load view: a graph load folds its own copies of the payloads it adopts
// (a snapshot's details, a record_observation's observation); every other
// served entry passes as it is, and every other context call goes through.
import { describe, expect, test } from "vitest";
import { GRAPH_DELTA_TYPE, OBSERVATION_TYPE } from "../../core/src/store/codecs.js";
import type { StoreContext, StoreEntry } from "../../core/src/store/graph-store.js";
import { loadViewOf } from "../../host/storage/load-view.js";

const obs = { id: "o1", summary: "s", importance: "med", sourceEntryIds: ["e1"], timestamp: "t", parentNode: "n1" };

function contextOf(entries: StoreEntry[], appended: unknown[] = []): StoreContext {
  return {
    appendEntry: (customType, data) => appended.push([customType, data]),
    getLeafId: () => "leaf",
    getBranch: () => entries,
  };
}

describe("loadViewOf", () => {
  test("a snapshot's details and a record_observation's observation are served as copies", () => {
    const details = { type: "session-owl", nodes: [{ id: "n1", childNodeIds: [], observationIds: [] }] };
    const batch = {
      kind: "graph_delta",
      deltas: [
        { type: "create_node", id: "n1" },
        { type: "record_observation", obs },
      ],
    };
    const legacy = { kind: "graph_delta", delta: { type: "record_observation", obs } };
    const view = loadViewOf(
      contextOf([
        { type: "compaction", id: "c1", details },
        { type: "custom", id: "d1", customType: GRAPH_DELTA_TYPE, data: batch },
        { type: "custom", id: "d2", customType: GRAPH_DELTA_TYPE, data: legacy },
      ]),
    );
    const [snap, d1, d2] = view.getBranch("leaf");
    if (snap?.type !== "compaction" || d1?.type !== "custom" || d2?.type !== "custom")
      throw new Error("entries served");
    expect(snap.details).toEqual(details);
    expect(snap.details).not.toBe(details);
    const served = d1.data as typeof batch;
    expect(served.deltas[0]).toBe(batch.deltas[0]); // copied by value into the graph anyway
    expect(served.deltas[1]).toEqual(batch.deltas[1]);
    expect((served.deltas[1] as { obs: unknown }).obs).not.toBe(obs);
    expect((d2.data as typeof legacy).delta.obs).not.toBe(obs);
    expect((d2.data as typeof legacy).delta.obs).toEqual(obs);
  });

  test("every other entry, and malformed payloads, pass as they are; the other calls go through", () => {
    const observation = { type: "custom", id: "o", customType: OBSERVATION_TYPE, data: { records: [obs] } } as const;
    const bare = { type: "compaction", id: "c0" } as const;
    const malformed = { type: "custom", id: "m", customType: GRAPH_DELTA_TYPE, data: null } as const;
    const appended: unknown[] = [];
    const view = loadViewOf(contextOf([observation, bare, malformed], appended));
    const [o, c, m] = view.getBranch(view.getLeafId());
    expect(o).toBe(observation);
    expect(c).toBe(bare);
    expect(m).toEqual(malformed);
    view.appendEntry("t", { x: 1 });
    expect(appended).toEqual([["t", { x: 1 }]]);
  });
});
