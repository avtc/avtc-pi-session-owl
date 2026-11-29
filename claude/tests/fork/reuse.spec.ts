// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Observation reuse across a session family: which whole entries a shared
// segment imports (the plan over its render groups), and where each member's
// persisted entries are read from.
import { beforeEach, describe, expect, test } from "vitest";
import type { RenderGroup } from "../../core/src/format/chunk.js";
import { forkKeysOf } from "../../host/fork/registry.js";
import {
  type FamilyObservation,
  type FamilyObservations,
  familyObservationsOf,
  planImports,
} from "../../host/fork/reuse.js";
import { getBinding } from "../../host/runs/bind.js";
import * as hostState from "../../host/state.js";
import { getSessionStorage, peekSessionStorage, releaseSessionStorage } from "../../host/storage/session-storage.js";
import { createHarness } from "../helpers/harness.js";

const group = (...ids: string[]): RenderGroup => ({
  blocks: ids.map((entryId) => ({ text: `<USER entryId=${entryId}>…</USER>`, entryId })),
});

const record = (id: string, cites: string[]) => ({
  id,
  summary: `saw ${cites.join("+")}`,
  importance: "med",
  sourceEntryIds: cites,
  timestamp: "2026-11-29T00:00:00.000Z",
  parentNode: "n1",
});

function observation(
  from: string,
  coversFromId: string,
  coversUpToId: string,
  records: unknown[],
  ts = 0,
): FamilyObservation {
  return { from, entry: { coversFromId, coversUpToId, records: records as never, tokenCount: 0 }, ts };
}

function familyOf(...items: FamilyObservation[]): FamilyObservations {
  const byFirst = new Map<string, FamilyObservation[]>();
  for (const item of items)
    byFirst.set(item.entry.coversFromId, [...(byFirst.get(item.entry.coversFromId) ?? []), item]);
  return byFirst;
}

const ranges = (plan: ReturnType<typeof planImports>) =>
  plan.imports.map((i) => `${i.from}:${i.firstEntryId}..${i.lastEntryId}/${i.records.length}`);

describe("fork reuse — the plan of a shared segment", () => {
  test("an entry over whole groups from the segment's start is imported; the rest starts after it", () => {
    const groups = [group("u1"), group("a1", "r1"), group("u2")];
    const plan = planImports(groups, familyOf(observation("main", "u1", "r1", [record("o1", ["u1", "r1"])])));
    expect(ranges(plan)).toEqual(["main:u1..r1/1"]);
    expect(plan.restFrom).toBe(2);
    expect(plan.imports[0]?.records[0]).toEqual({
      summary: "saw u1+r1",
      importance: "med",
      sourceEntryIds: ["u1", "r1"],
    });
  });

  test("consecutive entries chain, from any member; of two at one group the one reaching furthest wins", () => {
    const groups = [group("u1"), group("u2"), group("u3"), group("u4")];
    const plan = planImports(
      groups,
      familyOf(
        observation("main", "u1", "u1", [record("o1", ["u1"])]),
        observation("fork", "u1", "u2", [record("o7", ["u2"])]),
        observation("main", "u3", "u4", [record("o2", ["u3", "u4"])]),
      ),
    );
    expect(ranges(plan)).toEqual(["fork:u1..u2/1", "main:u3..u4/1"]);
    expect(plan.restFrom).toBe(4);
  });

  test("an entry starting past an unobserved group is never taken (the frontier only moves forward)", () => {
    const groups = [group("u1"), group("u2"), group("u3")];
    const plan = planImports(groups, familyOf(observation("main", "u2", "u3", [record("o1", ["u2"])])));
    expect(plan.imports).toEqual([]);
    expect(plan.restFrom).toBe(0);
  });

  test("an entry ending inside a group, or past the segment, is not taken", () => {
    const groups = [group("a1", "r1"), group("u2")];
    const insideGroup = observation("main", "a1", "a1", [record("o1", ["a1"])]);
    const pastSegment = observation("fork", "a1", "u9", [record("o2", ["a1"])]);
    expect(planImports(groups, familyOf(insideGroup, pastSegment)).imports).toEqual([]);
  });

  test("an entry citing an entry outside its range, or holding a record that does not decode, is not taken", () => {
    const groups = [group("u1"), group("u2")];
    const foreign = observation("main", "u1", "u1", [record("o1", ["u1", "u2"])]);
    expect(planImports(groups, familyOf(foreign)).imports).toEqual([]);
    const broken = observation("main", "u1", "u1", [{ id: 7 }]);
    expect(planImports(groups, familyOf(broken)).imports).toEqual([]);
  });

  test("of two entries reaching as far, one with records beats an empty verdict, then the newer wins", () => {
    const groups = [group("u1"), group("u2")];
    // the member's empty verdict, later repaired with records over the same range
    const empty = observation("main", "u1", "u1", [], 1);
    const repaired = observation("main", "u1", "u1", [record("o2", ["u1"])], 2);
    expect(ranges(planImports(groups, familyOf(empty, repaired)))).toEqual(["main:u1..u1/1"]);
    expect(ranges(planImports(groups, familyOf(repaired, empty)))).toEqual(["main:u1..u1/1"]);
    const older = observation("main", "u1", "u1", [record("o3", ["u1"])], 3);
    const newer = observation("fork", "u1", "u1", [record("o4", ["u1"]), record("o5", ["u1"])], 4);
    expect(ranges(planImports(groups, familyOf(newer, older)))).toEqual(["fork:u1..u1/2"]);
  });

  test("an entry with records beats an empty verdict even when the verdict reaches further", () => {
    const groups = [group("u1"), group("u2"), group("u3")];
    const wideEmpty = observation("fork", "u1", "u2", [], 9);
    const withRecords = observation("main", "u1", "u1", [record("o1", ["u1"])], 1);
    expect(ranges(planImports(groups, familyOf(wideEmpty, withRecords)))).toEqual(["main:u1..u1/1"]);
    // with no entry holding records there, the empty verdict reaching furthest is taken
    const narrowEmpty = observation("main", "u1", "u1", [], 1);
    expect(ranges(planImports(groups, familyOf(narrowEmpty, wideEmpty)))).toEqual(["fork:u1..u2/0"]);
  });

  test("an empty verdict imports with no records; no family imports nothing", () => {
    const groups = [group("u1"), group("u2")];
    expect(ranges(planImports(groups, familyOf(observation("main", "u1", "u1", []))))).toEqual(["main:u1..u1/0"]);
    expect(planImports(groups, new Map())).toEqual({ imports: [], restFrom: 0 });
  });
});

// ---- where the members' entries are read from --------------------------------------

const harness = createHarness();

beforeEach(async () => {
  await harness.load();
  harness.env.set("CLAUDE_CONFIG_DIR", "/cfg");
});

const spawnBlock = (id: string) => ({
  type: "tool_use",
  id,
  name: "Agent",
  input: { description: "probe", subagent_type: "fork", prompt: "look around" },
});

function row(uuid: string, type: "user" | "assistant", content: unknown[], door = "assistant") {
  return { uuid, door, origin: { kind: type === "user" ? "composer" : "model" }, message: { type, content } };
}

const text = (t: string) => [{ type: "text", text: t }];
const settle = () => new Promise((r) => setTimeout(r, 20));

/** Main loads its context at its first turn end, then spawns a fork. */
async function forkFamily(sessionId: string, agentId: string): Promise<string> {
  await harness.dispatch("classic.SessionStart", { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl` });
  await harness.dispatch("session.append", row("p0", "user", text("Build the demo"), "prompt"));
  await harness.dispatch("turn.complete", { answer: "ok", isAborted: false });
  await harness.dispatch("session.append", row("a2", "assistant", [spawnBlock(`toolu_${agentId}`)]));
  harness.setAgentRoster([{ id: agentId, type: "fork" }]);
  await harness.dispatch("session.append", {
    ...row(`${agentId}-1`, "assistant", [spawnBlock(`toolu_${agentId}`)]),
    agentId,
  });
  await settle();
  return hostState.conversationKey(sessionId, agentId);
}

/** The store file adapter (the main conversation's storage carries it). */
const fsOf = (sessionId: string) => getSessionStorage(sessionId, sessionId, null).fs;

const payload = (from: string, upTo: string) => ({
  coversFromId: from,
  coversUpToId: upTo,
  records: [record("o1", [from])],
  tokenCount: 1,
});

describe("fork reuse — the family's persisted entries", () => {
  test("a fork reads its parent's entries from the parent's loaded context, never its own", async () => {
    const forkKey = await forkFamily("sess-u1", "fu");
    expect(forkKeysOf("sess-u1")).toEqual([forkKey]);
    const main = peekSessionStorage("sess-u1");
    expect(main?.sharedPrepared).toBeTruthy();
    main?.ledger.append("observation", payload("x1", "x2"), "x2");
    getSessionStorage(forkKey, "sess-u1", "fu").ledger.append("observation", payload("y1", "y2"), "y2");
    const family = await familyObservationsOf("sess-u1", forkKey, fsOf("sess-u1"), []);
    expect(family.get("x1")?.map((o) => [o.from, o.entry.coversUpToId])).toEqual([["sess-u1", "x2"]]);
    expect(family.has("y1")).toBe(false);
  });

  test("main reads a released fork's entries from the fork's directory, and a resident fork's unflushed ones", async () => {
    const forkKey = await forkFamily("sess-u2", "fv");
    const fork = getSessionStorage(forkKey, "sess-u2", "fv");
    fork.ledger.append("observation", payload("y1", "y2"), "y2");
    // resident, unflushed: its live records
    let family = await familyObservationsOf("sess-u2", "sess-u2", fsOf("sess-u2"), []);
    expect(family.get("y1")?.map((o) => o.from)).toEqual([forkKey]);
    // released at its turn end: its directory
    await fork.ledger.flush();
    releaseSessionStorage(forkKey);
    family = await familyObservationsOf("sess-u2", "sess-u2", fsOf("sess-u2"), []);
    expect(family.get("y1")?.map((o) => [o.from, o.entry.coversUpToId])).toEqual([[forkKey, "y2"]]);
    expect(family.has("x1")).toBe(false);
  });

  /** A later write time than every record so far (records order by it):
   *  waits until the clock has moved on, never a fixed pause. */
  const later = async (): Promise<void> => {
    const from = Date.now();
    while (Date.now() <= from) await new Promise((r) => setTimeout(r, 1));
  };

  test("a fork with a loaded context offers its own entries only — never the base it inherited", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-u3", transcript_path: "/t/sess-u3.jsonl" });
    await harness.dispatch("session.append", row("p0", "user", text("Build the demo"), "prompt"));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false });
    peekSessionStorage("sess-u3")?.ledger.append("observation", payload("x1", "x2"), "p0"); // main's, pre-fork
    await harness.dispatch("session.append", row("a2", "assistant", [spawnBlock("toolu_fw")]));
    harness.setAgentRoster([{ id: "fw", type: "fork" }]);
    await harness.dispatch("session.append", { ...row("fw-1", "assistant", [spawnBlock("toolu_fw")]), agentId: "fw" });
    await settle();
    const forkKey = hostState.conversationKey("sess-u3", "fw");
    await getBinding(forkKey, "sess-u3", "fw").pinCore(); // the fork's context loads with its base
    expect(peekSessionStorage(forkKey)?.sharedPrepared).toBeTruthy();
    getSessionStorage(forkKey, "sess-u3", "fw").ledger.append("observation", payload("y1", "y2"), "fw-1");
    const family = await familyObservationsOf("sess-u3", "sess-u3", fsOf("sess-u3"), []);
    expect(family.get("y1")?.map((o) => o.from)).toEqual([forkKey]);
    expect(family.has("x1")).toBe(false); // main's own entry is never offered back through the fork's base
  });

  test("a member's entries before its own plain rescan are void; a reuse-mode rescan keeps them", async () => {
    const forkKey = await forkFamily("sess-u4", "fx");
    const main = peekSessionStorage("sess-u4");
    if (main === undefined) throw new Error("main storage resident");
    main.ledger.append("observation", payload("x1", "x2"), "a2");
    await later();
    main.ledger.append("rescan", { at: "2026-11-29T00:00:00.000Z", mode: "reuse" }, "a2");
    await later();
    main.ledger.append("observation", payload("w1", "w2"), "a2");
    let family = await familyObservationsOf("sess-u4", forkKey, fsOf("sess-u4"), []);
    expect([...family.keys()].sort()).toEqual(["w1", "x1"]);
    await later();
    main.ledger.append("rescan", { at: "2026-11-29T00:00:01.000Z" }, "a2");
    await later();
    main.ledger.append("observation", payload("z1", "z2"), "a2");
    family = await familyObservationsOf("sess-u4", forkKey, fsOf("sess-u4"), []);
    expect([...family.keys()]).toEqual(["z1"]);
  });

  test("the importer's own plain rescan voids every member entry written before it", async () => {
    const forkKey = await forkFamily("sess-u5", "fy");
    const fork = getSessionStorage(forkKey, "sess-u5", "fy");
    fork.ledger.append("observation", payload("y1", "y2"), "fy-1"); // e.g. a copy of main's old entry
    await later();
    const main = peekSessionStorage("sess-u5");
    if (main === undefined) throw new Error("main storage resident");
    main.ledger.append("rescan", { at: "2026-11-29T00:00:00.000Z" }, "a2");
    await later();
    fork.ledger.append("observation", payload("y3", "y4"), "fy-1");
    const family = await familyObservationsOf("sess-u5", "sess-u5", fsOf("sess-u5"), [main.ledger.liveRecords()]);
    expect([...family.keys()]).toEqual(["y3"]);
  });

  test("a member's own rescan voids the copies another member holds of what it discarded", async () => {
    const forkA = await forkFamily("sess-u7", "fa");
    await harness.dispatch("session.append", row("a3", "assistant", [spawnBlock("toolu_fb")]));
    harness.setAgentRoster([
      { id: "fa", type: "fork" },
      { id: "fb", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fb-1", "assistant", [spawnBlock("toolu_fb")]), agentId: "fb" });
    await settle();
    const forkB = hostState.conversationKey("sess-u7", "fb");
    expect([...forkKeysOf("sess-u7")].sort()).toEqual([forkA, forkB].sort());
    const a = getSessionStorage(forkA, "sess-u7", "fa");
    a.ledger.append("observation", payload("x1", "x2"), "fa-1"); // fork A's, then discarded
    await later();
    a.ledger.append("rescan", { at: "2026-11-29T00:00:00.000Z" }, "fa-1");
    await later();
    // fork B's copy of it, written after fork A's rescan
    const b = getSessionStorage(forkB, "sess-u7", "fb");
    b.ledger.append("observation", { ...payload("x1", "x2"), records: [record("c9", ["x1"])] }, "fb-1");
    b.ledger.append("observation", payload("y1", "y2"), "fb-1"); // fork B's own: read
    const family = await familyObservationsOf("sess-u7", "sess-u7", fsOf("sess-u7"), []);
    expect(family.has("x1")).toBe(false);
    expect(family.get("y1")?.map((o) => o.from)).toEqual([forkB]);
  });

  test("the importer's rescan voids a member's earlier entry in every copy another member writes later", async () => {
    const forkA = await forkFamily("sess-u8", "fa");
    await harness.dispatch("session.append", row("a3", "assistant", [spawnBlock("toolu_fb")]));
    harness.setAgentRoster([
      { id: "fa", type: "fork" },
      { id: "fb", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fb-1", "assistant", [spawnBlock("toolu_fb")]), agentId: "fb" });
    await settle();
    const forkB = hostState.conversationKey("sess-u8", "fb");
    const main = peekSessionStorage("sess-u8");
    if (main === undefined) throw new Error("main storage resident");
    getSessionStorage(forkA, "sess-u8", "fa").ledger.append("observation", payload("x1", "x2"), "fa-1");
    await later();
    main.ledger.append("rescan", { at: "2026-11-29T00:00:00.000Z" }, "a3"); // the importer's rescan
    await later();
    // fork B copies fork A's entry after main's rescan
    const copy = { ...payload("x1", "x2"), records: [record("c9", ["x1"])] };
    const b = getSessionStorage(forkB, "sess-u8", "fb");
    b.ledger.append("observation", copy, "fb-1");
    b.ledger.append("observation", payload("y1", "y2"), "fb-1"); // fork B's own: read
    const family = await familyObservationsOf("sess-u8", "sess-u8", fsOf("sess-u8"), [main.ledger.liveRecords()]);
    expect(family.has("x1")).toBe(false);
    expect(family.get("y1")?.map((o) => o.from)).toEqual([forkB]);
  });

  test("a copy of an entry a rescan voided stays void, however late it was written", async () => {
    const forkKey = await forkFamily("sess-u6", "fz");
    const main = peekSessionStorage("sess-u6");
    if (main === undefined) throw new Error("main storage resident");
    main.ledger.append("observation", payload("x1", "x2"), "a2"); // main's, then discarded
    await later();
    main.ledger.append("rescan", { at: "2026-11-29T00:00:00.000Z" }, "a2");
    await later();
    // written after the rescan: a copy of main's discarded entry (taken from
    // another fork's copy), and an entry of the fork's own over the same range
    const fork = getSessionStorage(forkKey, "sess-u6", "fz");
    fork.ledger.append("observation", { ...payload("x1", "x2"), records: [record("c9", ["x1"])] }, "fz-1");
    fork.ledger.append(
      "observation",
      { ...payload("x1", "x2"), records: [{ ...record("o2", ["x1", "x2"]), summary: "the fork's own view" }] },
      "fz-1",
    );
    const family = await familyObservationsOf("sess-u6", "sess-u6", fsOf("sess-u6"), [main.ledger.liveRecords()]);
    expect(family.get("x1")?.map((o) => o.entry.records.map((r) => r.summary))).toEqual([["the fork's own view"]]);
  });
});
