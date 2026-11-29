// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A fork's store load serves its base ahead of its own state: the inherited
// rows are indexed first (never flushed into the fork's directory), the
// inherited records merge into the fold order with the fork's own fold, and
// a base snapshot's parts are read from the directory of the conversation
// that wrote them.
import { beforeEach, describe, expect, test } from "vitest";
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
  function inheritedOf(records: LedgerRecord[], dirOf: (r: LedgerRecord) => string = () => PARENT): InheritedRecords {
    return { records, partsDirOf: dirOf };
  }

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

  test("an inherited parts snapshot loads from its writer's directory; the fork's own resolve from its own", async () => {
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
      inherited: { rows: inheritedRows, records: [], partsDirOf: () => PARENT },
    });
    expect(mirror.arrivalOrder()).toEqual(["b1", "b2", "f1"]);
    expect(mirror.servedBranch("f1")).toEqual(["b1", "b2", "f1"]);
    expect(loaded.prepared.branchThrough("f1")).toEqual(["b1", "b2", "f1"]);
    await mirror.flush();
    expect([...mem.files.keys()].filter((p) => p.startsWith(`${FORK}/`)).sort()).toEqual(rowsBefore);
  });
});
