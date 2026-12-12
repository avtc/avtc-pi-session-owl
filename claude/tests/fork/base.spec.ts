// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The fork base over real parent writers: the rows the parent serves through
// the fork point (a result arriving after the point is cut), the records
// within the high-water mark (the parent's later records — its live writer's
// and any new producer's — are excluded), the frozen copy, a fork of a fork
// inheriting its parent's base, and the descriptor round trip.
import { describe, expect, test } from "vitest";
import {
  baseRowsOf,
  FORK_BASE_FILENAME,
  type ForkBase,
  forkBaseFrom,
  forkDescriptorOf,
  highWaterOf,
  inheritedOf,
  parseForkDescriptor,
  partsDirOf,
  readForkDescriptor,
  withinHighWater,
  writeForkDescriptor,
} from "../../host/fork/base.js";
import type { ForkPoint } from "../../host/fork/detect.js";
import { createMemoryFs } from "../../host/storage/fs-adapter.js";
import { type LedgerRecord, LedgerWriter } from "../../host/storage/ledger.js";
import { MirrorWriter } from "../../host/storage/mirror.js";

const toolResult = (id: string) => ({ message: { type: "user", content: [{ type: "tool_result", tool_use_id: id }] } });
const text = (t: string) => ({ message: { type: "user", content: [{ type: "text", text: t }] } });
const assistant = { message: { type: "assistant", content: [{ type: "text", text: "a" }] } };

function point(parentLastUuid: string, parentKey = "s", parentAgentId: string | null = null): ForkPoint {
  return { parentKey, parentAgentId, parentLastUuid, basis: "derived", derivedUuid: parentLastUuid, refUuid: null };
}

function rec(producerId: string, seq: number): LedgerRecord {
  return { producerId, seq, ts: seq, marker: "m", at: "m", kind: "graph_delta", payload: { seq } } as LedgerRecord;
}

describe("baseRowsOf — the parent rows through the fork point", () => {
  function parentMirror(): MirrorWriter {
    const m = new MirrorWriter(createMemoryFs().adapter, "/owl/s", "p-main");
    m.bufferRow({ uuid: "u0", parentUuid: null, row: text("go") });
    m.bufferRow({ uuid: "a1", parentUuid: "u0", row: assistant });
    m.bufferRow({ uuid: "r1", parentUuid: "a1", row: toolResult("t1") });
    m.bufferRow({ uuid: "a2", parentUuid: "r1", row: assistant });
    return m;
  }

  test("the chain root → point, unflushed rows included", () => {
    const rows = baseRowsOf(parentMirror(), null, "r1");
    expect(rows?.map((r) => r.uuid)).toEqual(["u0", "a1", "r1"]);
  });

  test("a parallel result attached to an on-chain row but arriving after the point is cut", () => {
    const m = parentMirror();
    m.bufferRow({ uuid: "r1b", parentUuid: "a1", row: toolResult("t2") }); // the parent's later arrival
    expect(baseRowsOf(m, null, "r1")?.map((r) => r.uuid)).toEqual(["u0", "a1", "r1"]);
  });

  test("the prepared context's served branch wins (a rewind's dead rows stay out)", () => {
    const m = parentMirror();
    const served = (leaf: string) => (leaf === "r1" ? ["u0", "r1"] : null);
    expect(baseRowsOf(m, served, "r1")?.map((r) => r.uuid)).toEqual(["u0", "r1"]);
  });

  test("an unknown point answers null", () => {
    expect(baseRowsOf(parentMirror(), null, "nope")).toBeNull();
  });

  test("the rows are a frozen copy: later parent rows never reach it", () => {
    const m = parentMirror();
    const rows = baseRowsOf(m, null, "r1");
    m.bufferRow({ uuid: "late", parentUuid: "a2", row: text("later") });
    expect(Object.isFrozen(rows)).toBe(true);
    expect(rows?.map((r) => r.uuid)).toEqual(["u0", "a1", "r1"]);
  });
});

describe("highWaterOf / withinHighWater — the identity cut", () => {
  test("closed producers keep their newest seq; the live writer is cut at its mark", () => {
    const hw = highWaterOf([rec("old", 1), rec("old", 7), rec("live", 3), rec("live", 9)], {
      producerId: "live",
      lastSeq: 4,
    });
    expect(hw).toEqual({ old: 7, live: 4 });
  });

  test("the live writer with no record yet still caps at its mark (its later records are excluded)", () => {
    expect(highWaterOf([rec("old", 2)], { producerId: "live", lastSeq: 0 })).toEqual({ old: 2, live: 0 });
  });

  test("records past the mark and records of a producer the mark does not name are excluded", () => {
    const kept = withinHighWater([rec("old", 7), rec("live", 4), rec("live", 5), rec("newer", 1)], {
      old: 7,
      live: 4,
    });
    expect(kept.map((r) => `${r.producerId}:${r.seq}`)).toEqual(["old:7", "live:4"]);
  });
});

describe("forkBaseFrom — the parent's state at the fork moment", () => {
  test("a live parent ledger: the base holds what existed at the fork, never the parent's later writes", async () => {
    const fs = createMemoryFs().adapter;
    const ledger = new LedgerWriter(fs, "/owl/s", "p-main");
    ledger.append("graph_delta", { n: 1 }, "u0");
    await ledger.flush();
    ledger.append("graph_delta", { n: 2 }, "r1"); // buffered at the fork moment
    const live = { producerId: ledger.producerId, lastSeq: ledger.lastSeq };
    const atFork = [...ledger.liveRecords()];
    const base = forkBaseFrom({
      point: point("r1"),
      parentSessionId: "s",
      parentDir: "/owl/s",
      rows: [],
      arrival: [],
      ownRecords: atFork,
      live,
      parentBase: null,
      createdAt: 5,
    });
    ledger.append("graph_delta", { n: 3 }, "a2"); // the parent's post-fork write
    expect(base.records.map((r) => (r.payload as { n: number }).n)).toEqual([1, 2]);
    expect(base.hw).toEqual({ "p-main": 2 });
    expect(Object.isFrozen(base.records)).toBe(true);
  });

  test("the base keeps the parent's arrival order as a frozen copy, and a load of it places by that order", () => {
    const arrival = ["u0", "x", "r1"];
    const base = forkBaseFrom({
      point: point("r1"),
      parentSessionId: "s",
      parentDir: "/owl/s",
      rows: [],
      arrival,
      ownRecords: [],
      live: null,
      parentBase: null,
      createdAt: 5,
    });
    arrival.push("a2"); // the parent's later arrival
    expect(base.arrival).toEqual(["u0", "x", "r1"]);
    expect(Object.isFrozen(base.arrival)).toBe(true);
    expect(inheritedOf(base).arrival).toBe(base.arrival);
  });

  test("a parent fold read after the fork moment is cut by the live writer's mark", () => {
    const base = forkBaseFrom({
      point: point("r1"),
      parentSessionId: "s",
      parentDir: "/owl/s",
      rows: [],
      arrival: [],
      ownRecords: [rec("p-old", 1), rec("p-main", 1), rec("p-main", 2), rec("p-main", 3)],
      live: { producerId: "p-main", lastSeq: 2 },
      parentBase: null,
      createdAt: 5,
    });
    expect(base.records.map((r) => `${r.producerId}:${r.seq}`)).toEqual(["p-old:1", "p-main:1", "p-main:2"]);
  });

  test("a record another producer wrote after the fork moment is no part of the base (a parent re-created meanwhile)", () => {
    const late = { ...rec("p-new", 1), ts: 9 }; // the parent's next writer, after the cut at 5
    const base = forkBaseFrom({
      point: point("r1"),
      parentSessionId: "s",
      parentDir: "/owl/s",
      rows: [],
      arrival: [],
      ownRecords: [rec("p-old", 1), late, rec("p-main", 1)],
      live: { producerId: "p-main", lastSeq: 1 },
      parentBase: null,
      createdAt: 5,
    });
    expect(base.records.map((r) => `${r.producerId}:${r.seq}`)).toEqual(["p-old:1", "p-main:1"]);
    expect(base.hw).toEqual({ "p-old": 1, "p-main": 1 });
  });

  test("a fork of a fork inherits its parent's base (records, cut, and their parts directory)", () => {
    const parentBase = forkBaseFrom({
      point: point("r1"),
      parentSessionId: "s",
      parentDir: "/owl/s",
      rows: [],
      arrival: [],
      ownRecords: [rec("p-main", 1)],
      live: { producerId: "p-main", lastSeq: 1 },
      parentBase: null,
      createdAt: 5,
    });
    const child: ForkBase = forkBaseFrom({
      point: point("f1-b", "s|f1", "f1"),
      parentSessionId: "s",
      parentDir: "/owl/s-f1",
      rows: [],
      arrival: [],
      ownRecords: [rec("p-f1", 1), rec("p-f1", 2)],
      live: { producerId: "p-f1", lastSeq: 2 },
      parentBase,
      createdAt: 6,
    });
    expect(child.hw).toEqual({ "p-main": 1, "p-f1": 2 });
    expect(child.records.map((r) => `${r.producerId}:${r.seq}`)).toEqual(["p-main:1", "p-f1:1", "p-f1:2"]);
    const [inherited, own] = [child.records[0], child.records[1]];
    if (inherited === undefined || own === undefined) throw new Error("records present");
    expect(partsDirOf(child, inherited)).toBe("/owl/s");
    expect(partsDirOf(child, own)).toBe("/owl/s-f1");
  });
});

describe("the fork-base descriptor", () => {
  const base = forkBaseFrom({
    point: point("r1", "s|f1", "f1"),
    parentSessionId: "s",
    parentDir: "/owl/s-f1",
    rows: [],
    arrival: [],
    ownRecords: [rec("p-f1", 3)],
    live: { producerId: "p-f1", lastSeq: 3 },
    parentBase: null,
    createdAt: 42,
  });

  test("written into the fork's directory and read back", async () => {
    const fs = createMemoryFs().adapter;
    await writeForkDescriptor(fs, "/owl/s-f2", base);
    expect(await fs.readText(`/owl/s-f2/${FORK_BASE_FILENAME}`)).toContain('"parentLastUuid":"r1"');
    expect(await readForkDescriptor(fs, "/owl/s-f2")).toEqual({
      v: 1,
      parentSessionId: "s",
      parentAgentId: "f1",
      parentLastUuid: "r1",
      hw: { "p-f1": 3 },
      createdAt: 42,
    });
  });

  test("an absent or foreign file reads as null", async () => {
    const fs = createMemoryFs().adapter;
    expect(await readForkDescriptor(fs, "/owl/none")).toBeNull();
    expect(parseForkDescriptor("{")).toBeNull();
    expect(parseForkDescriptor(JSON.stringify({ ...forkDescriptorOf(base), v: 2 }))).toBeNull();
    expect(parseForkDescriptor(JSON.stringify({ ...forkDescriptorOf(base), hw: { p: -1 } }))).toBeNull();
    expect(parseForkDescriptor(JSON.stringify({ ...forkDescriptorOf(base), parentAgentId: 7 }))).toBeNull();
  });

  test("a main-conversation parent round-trips its null agent id", () => {
    const main = { ...forkDescriptorOf(base), parentAgentId: null };
    expect(parseForkDescriptor(JSON.stringify(main))).toEqual(main);
  });
});
