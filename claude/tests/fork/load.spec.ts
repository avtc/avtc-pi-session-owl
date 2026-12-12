// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A fork's store load serves its base ahead of its own state: the inherited
// rows are indexed first (never flushed into the fork's directory), the
// inherited records merge into the fold order with the fork's own fold, and
// a base snapshot's parts are read from the directory of the conversation
// that wrote them.
import { beforeEach, describe, expect, test } from "vitest";
import { childLinksConsistent } from "../../core/src/graph/invariants.js";
import {
  getGraphStore,
  type LoadResult,
  load,
  resetConversationStates,
  type StoreContext,
} from "../../core/src/store/graph-store.js";
import type { SessionOwlGraph } from "../../core/src/types.js";
import { baseRowsOf, forkBaseFrom, inheritedOf as inheritedOfBase } from "../../host/fork/base.js";
import { loadStoreState } from "../../host/start/backfill.js";
import { createMemoryFs } from "../../host/storage/fs-adapter.js";
import { type LedgerRecord, LedgerWriter } from "../../host/storage/ledger.js";
import { type MirroredRow, MirrorWriter } from "../../host/storage/mirror.js";
import { resolveLoadSnapshot } from "../../host/storage/snapshot.js";
import { type InheritedRecords, prepareStoreContext } from "../../host/storage/store-context.js";

const mem = createMemoryFs();
const fs = mem.adapter;
const PARENT = "/owl/s";
const FORK = "/owl/s-f1";

beforeEach(() => {
  mem.files.clear();
});

function rec(producerId: string, seq: number, ts: number, kind: LedgerRecord["kind"] = "graph_delta"): LedgerRecord {
  return { producerId, seq, ts, marker: "b1", at: "b1", kind, payload: { n: `${producerId}:${seq}` } };
}

const userRow = (uuid: string, parentUuid: string | null, text: string, timestamp: string): MirroredRow => ({
  uuid,
  parentUuid,
  row: {
    uuid,
    timestamp,
    door: "prompt",
    origin: { kind: "composer" },
    message: { type: "user", content: [{ type: "text", text }] },
  },
});

const ids = (records: readonly LedgerRecord[]) => records.map((r) => `${r.producerId}:${r.seq}`);

describe("resolveLoadSnapshot — parts read from the writer's directory", () => {
  test("a per-record directory resolves an inherited parts snapshot the fork's directory never holds", async () => {
    await fs.writeText(`${PARENT}/snap-x-1-of-2.json`, '{"type":"session-owl",');
    await fs.writeText(`${PARENT}/snap-x-2-of-2.json`, '"version":"v1"}');
    const text = '{"type":"session-owl","version":"v1"}';
    const parts: LedgerRecord = {
      ...rec("p-main", 2, 2, "SNAPSHOT_PARTS"),
      payload: { snapId: "x", files: ["snap-x-1-of-2.json", "snap-x-2-of-2.json"], totalChars: text.length },
    };
    const summary: LedgerRecord = { ...rec("p-main", 1, 1, "summary"), payload: { text: "the summary" } };
    const records = [summary, parts];
    const witnesses = new Set(["the summary"]);
    expect(await resolveLoadSnapshot(fs, FORK, records, () => true, witnesses)).toBeNull(); // orphaned there
    const resolved = await resolveLoadSnapshot(
      fs,
      () => PARENT,
      records,
      () => true,
      witnesses,
    );
    expect(resolved?.details).toEqual({ type: "session-owl", version: "v1" });
  });
});

describe("prepareStoreContext — inherited records", () => {
  function inheritedOf(
    records: LedgerRecord[],
    dirOf: (r: LedgerRecord) => string = () => PARENT,
    arrival: readonly string[] = [],
  ): InheritedRecords {
    return { records, partsDirOf: dirOf, arrival };
  }

  test("an inherited record anchored at a row off the base's branch is served where its parent serves it", async () => {
    // the parent's mirror: a served row, then x (a canceled command's echo —
    // off the served branch), then the next served row; the fork's mirror
    // holds the served rows only
    const anchored = (seq: number, row: string): LedgerRecord => ({ ...rec("p-main", seq, seq), marker: row, at: row });
    const ledger = new LedgerWriter(fs, FORK, "p-fork", () => 9);
    const mirror = new MirrorWriter(fs, FORK, "p-fork");
    mirror.adoptRows([
      userRow("b1", null, "go", "2026-11-29T00:00:00.000Z"),
      userRow("b2", "b1", "more", "2026-11-29T00:00:02.000Z"),
      userRow("f1", "b2", "directive", "2026-11-29T00:00:03.000Z"),
    ]);
    const prepared = await prepareStoreContext(fs, FORK, ledger, mirror, {
      inherited: inheritedOf([anchored(1, "b1"), anchored(2, "x"), anchored(3, "b2")], () => PARENT, ["b1", "x", "b2"]),
    });
    const served = prepared.ctx.getBranch("f1").map((e) => e.id);
    expect(served).toEqual(["b1", "p-main:1", "p-main:2", "b2", "p-main:3", "f1"]);
    expect(prepared.arrivalOrder()).toEqual(["b1", "x", "b2", "f1"]);
  });

  test("inherited records merge into the fold order with the own fold, and stay through a refresh", async () => {
    let now = 2;
    const ledger = new LedgerWriter(fs, FORK, "p-fork", () => now);
    ledger.append("graph_delta", { n: "own-2" }, "b1");
    now = 4;
    ledger.append("graph_delta", { n: "own-4" }, "b1");
    await ledger.flush();
    const mirror = new MirrorWriter(fs, FORK, "p-fork");
    mirror.adoptRows([userRow("b1", null, "go", "2026-11-29T00:00:00.000Z")]);
    const prepared = await prepareStoreContext(fs, FORK, ledger, mirror, {
      inherited: inheritedOf([rec("p-main", 2, 3), rec("p-main", 1, 1)]),
    });
    expect(ids(prepared.recordsRef.flushed)).toEqual(["p-main:1", "p-fork:1", "p-main:2", "p-fork:2"]);
    expect(prepared.recordsRef.quarantinedDropped).toBe(0); // counted over the own fold only
    now = 5;
    ledger.append("graph_delta", { n: "own-5" }, "b1");
    await ledger.flush();
    await prepared.refresh();
    expect(ids(prepared.recordsRef.flushed)).toEqual(["p-main:1", "p-fork:1", "p-main:2", "p-fork:2", "p-fork:3"]);
  });

  test("an own record repeating an inherited identity is served once", async () => {
    const ledger = new LedgerWriter(fs, FORK, "p-fork", () => 9);
    await fs.writeText(`${FORK}/ledger-dup.jsonl`, `${JSON.stringify(rec("p-main", 1, 1))}\n`);
    const mirror = new MirrorWriter(fs, FORK, "p-fork");
    const prepared = await prepareStoreContext(fs, FORK, ledger, mirror, {
      inherited: inheritedOf([rec("p-main", 1, 1)]),
    });
    expect(ids(prepared.recordsRef.flushed)).toEqual(["p-main:1"]);
  });

  test("an inherited parts snapshot loads from its writer's directory, never the fork's", async () => {
    await fs.writeText(`${PARENT}/snap-y-1-of-1.json`, '{"type":"session-owl","version":"v1","from":"parent"}');
    const text = '{"type":"session-owl","version":"v1","from":"parent"}';
    const summaryText = "Summary of the parent's earlier work";
    const inherited = [
      { ...rec("p-main", 1, 1, "summary"), marker: "c1", at: "c1", payload: { text: summaryText } },
      {
        ...rec("p-main", 2, 2, "SNAPSHOT_PARTS"),
        marker: "c1",
        at: "c1",
        payload: { snapId: "y", files: ["snap-y-1-of-1.json"], totalChars: text.length },
      },
    ];
    const ledger = new LedgerWriter(fs, FORK, "p-fork", () => 9);
    const mirror = new MirrorWriter(fs, FORK, "p-fork");
    mirror.adoptRows([userRow("c1", null, summaryText, "2026-11-29T00:00:00.000Z")]);
    const prepared = await prepareStoreContext(fs, FORK, ledger, mirror, {
      inherited: inheritedOf(inherited, (r) => (r.producerId === "p-main" ? PARENT : "/elsewhere")),
    });
    expect(prepared.resolvedSnapshot()?.details).toEqual({ type: "session-owl", version: "v1", from: "parent" });
  });
});

describe("a fork's graph — its parent's graph at the fork point", () => {
  async function graphOf(ctx: StoreContext): Promise<{ result: LoadResult; graph: SessionOwlGraph }> {
    resetConversationStates();
    const result = await load(ctx);
    return { result, graph: getGraphStore().graph };
  }
  const node = (id: string) => ({
    type: "create_node",
    id,
    summary: id,
    importance: "med",
    parentNode: null,
    state: "active",
  });
  const delta = (...deltas: unknown[]) => ({ kind: "graph_delta", deltas });

  test("a parent record anchored at a row off the served branch replays where the parent replays it", async () => {
    // the parent: a served row, then x (a canceled command's echo — off the
    // served branch, the live tip while n2 was written), then the next one
    const rows = new MirrorWriter(fs, PARENT, "p-rows");
    rows.bufferRow(userRow("b1", null, "go", "2026-11-29T00:00:00.000Z"));
    rows.bufferRow(
      userRow("x", "b1", "<local-command-stdout>Cancelled</local-command-stdout>", "2026-11-29T00:00:01.000Z"),
    );
    rows.bufferRow(userRow("b2", "b1", "more", "2026-11-29T00:00:02.000Z"));
    await rows.flush();
    let now = 1;
    const writer = new LedgerWriter(fs, PARENT, "p-main", () => now);
    writer.append("graph_delta", delta(node("n1")), "b1");
    now = 2;
    writer.append("graph_delta", delta(node("n2")), "x");
    now = 3;
    writer.append("graph_delta", delta({ type: "mv", sourceIds: ["n2"], destId: "n1" }), "b2");
    await writer.flush();

    const parentMirror = new MirrorWriter(fs, PARENT, "p-main-load");
    const parent = await loadStoreState(parentMirror, new LedgerWriter(fs, PARENT, "p-main-load"), {
      sessionId: "s",
      fs,
      transcriptPath: null,
    });
    const parentGraph = await graphOf(parent.prepared.ctx);
    expect(parentGraph.result.skippedDeltas).toBe(0);
    expect(parentGraph.graph.nodes.get("n2" as never)?.parentNode).toBe("n1");

    const baseRows = baseRowsOf(parentMirror, (leaf) => parent.prepared.branchThrough(leaf), "b2");
    expect(baseRows?.map((r) => r.uuid)).toEqual(["b1", "b2"]); // x is no base row
    const base = forkBaseFrom({
      point: {
        parentKey: "s",
        parentAgentId: null,
        parentLastUuid: "b2",
        basis: "derived",
        derivedUuid: "b2",
        refUuid: null,
      },
      parentSessionId: "s",
      parentDir: PARENT,
      rows: baseRows ?? [],
      arrival: parent.prepared.arrivalOrder(),
      ownRecords: parent.prepared.recordsRef.flushed,
      live: null,
      parentBase: null,
      createdAt: 10,
    });
    const fork = await loadStoreState(new MirrorWriter(fs, FORK, "p-fork"), new LedgerWriter(fs, FORK, "p-fork"), {
      sessionId: "s",
      fs,
      transcriptPath: null,
      inherited: { ...inheritedOfBase(base), rows: base.rows },
    });
    const forkGraph = await graphOf(fork.prepared.ctx);
    expect(forkGraph.result.skippedDeltas).toBe(0);
    expect(forkGraph.graph.nodes.get("n2" as never)?.parentNode).toBe("n1");
    expect(forkGraph.graph.nodes.get("n1" as never)?.childNodeIds).toEqual(["n2"]);
    expect(childLinksConsistent(forkGraph.graph)).toBe(true);
  });
});

describe("loadStoreState — a fork's inherited rows", () => {
  test("indexed ahead of the own rows (whatever their stamps), never flushed into the fork's directory", async () => {
    // the fork's own first row, flushed in an earlier turn: its parent is the fork point
    const own = new MirrorWriter(fs, FORK, "p-fork-1");
    own.bufferRow(userRow("f1", "b2", "directive", "2026-11-29T00:00:05.000Z"));
    await own.flush();
    const rowsBefore = [...mem.files.keys()].filter((p) => p.startsWith(`${FORK}/`)).sort();
    const inheritedRows = [
      userRow("b1", null, "go", "2026-11-29T00:00:09.000Z"), // a later stamp than the fork's row
      userRow("b2", "b1", "more", "2026-11-29T00:00:01.000Z"),
    ];
    const mirror = new MirrorWriter(fs, FORK, "p-fork-2");
    const ledger = new LedgerWriter(fs, FORK, "p-fork-2");
    const loaded = await loadStoreState(mirror, ledger, {
      sessionId: "s",
      fs,
      transcriptPath: null,
      inherited: { rows: inheritedRows, records: [], partsDirOf: () => PARENT, arrival: [] },
    });
    expect(mirror.arrivalOrder()).toEqual(["b1", "b2", "f1"]);
    expect(mirror.servedBranch("f1")).toEqual(["b1", "b2", "f1"]);
    expect(loaded.prepared.branchThrough("f1")).toEqual(["b1", "b2", "f1"]);
    await mirror.flush();
    expect([...mem.files.keys()].filter((p) => p.startsWith(`${FORK}/`)).sort()).toEqual(rowsBefore);
  });
});
