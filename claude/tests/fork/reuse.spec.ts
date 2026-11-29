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

function observation(from: string, coversFromId: string, coversUpToId: string, records: unknown[]): FamilyObservation {
  return { from, entry: { coversFromId, coversUpToId, records: records as never, tokenCount: 0 } };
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
    const family = await familyObservationsOf("sess-u1", forkKey, fsOf("sess-u1"));
    expect(family.get("x1")?.map((o) => [o.from, o.entry.coversUpToId])).toEqual([["sess-u1", "x2"]]);
    expect(family.has("y1")).toBe(false);
  });

  test("main reads a released fork's entries from the fork's directory, and a resident fork's unflushed ones", async () => {
    const forkKey = await forkFamily("sess-u2", "fv");
    const fork = getSessionStorage(forkKey, "sess-u2", "fv");
    fork.ledger.append("observation", payload("y1", "y2"), "y2");
    // resident, unflushed: its live records
    let family = await familyObservationsOf("sess-u2", "sess-u2", fsOf("sess-u2"));
    expect(family.get("y1")?.map((o) => o.from)).toEqual([forkKey]);
    // released at its turn end: its directory
    await fork.ledger.flush();
    releaseSessionStorage(forkKey);
    family = await familyObservationsOf("sess-u2", "sess-u2", fsOf("sess-u2"));
    expect(family.get("y1")?.map((o) => [o.from, o.entry.coversUpToId])).toEqual([[forkKey, "y2"]]);
    expect(family.has("x1")).toBe(false);
  });
});
