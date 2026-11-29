// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The capture body's fork step through the register handlers: a fork loop's
// first row resolves its base against the main conversation's captured rows
// (the reference line in the fork transcript cross-checks); a fresh subagent
// and a machinery loop never register as forks. The base outlives the loop's
// per-turn release and goes with the subagent's handoff.
import { beforeEach, describe, expect, test } from "vitest";
import { getCapture } from "../../host/capture/append-handler.js";
import { isDeparted } from "../../host/core-instances.js";
import { forgetSpawn, recordSpawn } from "../../host/engine-bridge.js";
import { FORK_BASE_FILENAME, parseForkDescriptor } from "../../host/fork/base.js";
import { familyClaimsFor } from "../../host/fork/claims.js";
import { forkStateOf } from "../../host/fork/registry.js";
import * as hostState from "../../host/state.js";
import { peekSessionStorage } from "../../host/storage/session-storage.js";
import { createHarness } from "../helpers/harness.js";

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

function mainRow(uuid: string, type: "user" | "assistant", content: unknown[], door = "assistant") {
  return { uuid, door, origin: { kind: type === "user" ? "composer" : "model" }, message: { type, content } };
}

/** The probe's main rows around the spawn: prompt, a tool_result, then the
 *  spawning message (two thinking rows and the tool_use row). */
async function dispatchMainRows(toolUseId: string): Promise<void> {
  await harness.dispatch("session.append", mainRow("u0", "user", [{ type: "text", text: "go" }], "prompt"));
  await harness.dispatch(
    "session.append",
    mainRow("769d7cbd", "user", [{ type: "tool_result", tool_use_id: "t0", content: "ok" }], "tool-result"),
  );
  await harness.dispatch("session.append", mainRow("4e19e586", "assistant", [{ type: "thinking", thinking: "a" }]));
  await harness.dispatch("session.append", mainRow("46d07dbf", "assistant", [{ type: "thinking", thinking: "b" }]));
  await harness.dispatch("session.append", mainRow("d34984bb", "assistant", [spawnBlock(toolUseId)]));
}

describe("fork wiring — a fork loop's first row resolves its base", () => {
  test("the fork's spawn row finds main's spawning tool_use; the point excludes the spawning message", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-f", transcript_path: "/t/sess-f.jsonl" });
    await dispatchMainRows("toolu_X");
    harness.setAgentRoster([{ id: "f1", type: "fork" }]);
    await harness.dispatch("session.append", {
      ...mainRow("95a082a5", "assistant", [spawnBlock("toolu_X")]),
      agentId: "f1",
    });
    const key = hostState.conversationKey("sess-f", "f1");
    expect(forkStateOf(key)).toMatchObject({
      status: "ready",
      point: { parentKey: "sess-f", parentAgentId: null, parentLastUuid: "769d7cbd", basis: "derived" },
    });
    expect(getCapture(key)?.rowCache.has("95a082a5")).toBe(true); // the row itself is still captured
  });

  test("the fork transcript's reference line wins over a disagreeing derived point the parent knows", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-r", transcript_path: "/t/sess-r.jsonl" });
    await dispatchMainRows("toolu_R");
    await harness.fsWrite(
      "/t/sess-r/subagents/agent-f2.jsonl",
      `${JSON.stringify({ type: "fork-context-ref", agentId: "f2", parentSessionId: "sess-r", parentLastUuid: "u0", contextLength: 1 })}\n`,
    );
    harness.setAgentRoster([{ id: "f2", type: "fork" }]);
    await harness.dispatch("session.append", {
      ...mainRow("f2-1", "assistant", [spawnBlock("toolu_R")]),
      agentId: "f2",
    });
    expect(forkStateOf(hostState.conversationKey("sess-r", "f2"))).toMatchObject({
      status: "ready",
      point: { parentLastUuid: "u0", basis: "ref", derivedUuid: "769d7cbd" },
    });
  });

  test("a fresh subagent's first row (its prompt) never registers a fork", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-n", transcript_path: "/t/sess-n.jsonl" });
    await dispatchMainRows("toolu_N");
    harness.setAgentRoster([{ id: "g1", type: "general-purpose" }]);
    await harness.dispatch("session.append", {
      ...mainRow("g1-1", "user", [{ type: "text", text: "a fresh task" }], "prompt"),
      agentId: "g1",
    });
    expect(forkStateOf(hostState.conversationKey("sess-n", "g1"))).toBeUndefined();
  });

  test("a machinery loop is never examined, whatever its first row", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-m", transcript_path: "/t/sess-m.jsonl" });
    await dispatchMainRows("toolu_M");
    harness.setAgentRoster([{ id: "mx", type: "other-mod:worker" }]);
    await harness.dispatch("session.append", {
      ...mainRow("mx-1", "assistant", [spawnBlock("toolu_M")]),
      agentId: "mx",
    });
    expect(forkStateOf(hostState.conversationKey("sess-m", "mx"))).toBeUndefined();
  });

  test("rows outside the conversation ahead of the spawn row (an attachment, hook context) never hide the fork", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-h", transcript_path: "/t/sess-h.jsonl" });
    await dispatchMainRows("toolu_H");
    harness.setAgentRoster([{ id: "fh", type: "fork" }]);
    await harness.dispatch("session.append", {
      uuid: "fh-ctx",
      door: "hook-context",
      origin: { kind: "hook" },
      message: { type: "user", content: [{ type: "text", text: "start context" }] },
      agentId: "fh",
    });
    await harness.dispatch("session.append", {
      uuid: "fh-att",
      door: "attachment",
      origin: { kind: "system" },
      message: { type: "user", content: [{ type: "text", text: "an attachment" }] },
      agentId: "fh",
    });
    await new Promise((r) => setTimeout(r, 20)); // any restore read they started settles first
    await harness.dispatch("session.append", {
      ...mainRow("fh-1", "assistant", [spawnBlock("toolu_H")]),
      agentId: "fh",
    });
    expect(forkStateOf(hostState.conversationKey("sess-h", "fh"))).toMatchObject({
      status: "ready",
      point: { parentLastUuid: "769d7cbd" },
    });
  });

  test("a spawn mid-loop (the loop forks a child) never makes the spawning loop a fork", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-c", transcript_path: "/t/sess-c.jsonl" });
    await dispatchMainRows("toolu_C");
    harness.setAgentRoster([{ id: "g2", type: "general-purpose" }]);
    await harness.dispatch("session.append", {
      ...mainRow("g2-1", "user", [{ type: "text", text: "a fresh task" }], "prompt"),
      agentId: "g2",
    });
    await harness.dispatch("session.append", {
      ...mainRow("g2-2", "assistant", [spawnBlock("toolu_C")]),
      agentId: "g2",
    });
    expect(forkStateOf(hostState.conversationKey("sess-c", "g2"))).toBeUndefined();
  });
});

describe("fork wiring — the base's lifetime", () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));

  async function forkOff(sessionId: string, agentId: string, toolUseId: string): Promise<string> {
    await harness.dispatch("classic.SessionStart", { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl` });
    await dispatchMainRows(toolUseId);
    harness.setAgentRoster([{ id: agentId, type: "fork" }]);
    await harness.dispatch("session.append", {
      ...mainRow(`${agentId}-1`, "assistant", [spawnBlock(toolUseId)]),
      agentId,
    });
    await settle(); // the descriptor write is fire-and-forget
    return hostState.conversationKey(sessionId, agentId);
  }

  test("the base holds main's rows through the point; its descriptor lands in the fork's directory only", async () => {
    const key = await forkOff("sess-d", "fd", "toolu_D");
    const state = forkStateOf(key);
    if (state?.status !== "ready") throw new Error(`ready expected, got ${state?.status}`);
    expect(state.base.rows.map((r) => r.uuid)).toEqual(["u0", "769d7cbd"]);
    const configDir = hostState.getCachedConfigDir();
    if (configDir === null) throw new Error("config dir resolved");
    const forkDir = hostState.sessionDirPath(configDir, "sess-d", "fd");
    const mainDir = hostState.sessionDirPath(configDir, "sess-d", null);
    expect(state.base.parentDir).toBe(mainDir);
    const descriptor = await harness.fsRead(`${forkDir}/${FORK_BASE_FILENAME}`);
    expect(parseForkDescriptor(descriptor ?? "")).toMatchObject({
      v: 1,
      parentSessionId: "sess-d",
      parentAgentId: null,
      parentLastUuid: "769d7cbd",
    });
    expect(harness.fsPaths().filter((p) => p.startsWith(`${mainDir}/`) && p.endsWith(FORK_BASE_FILENAME))).toEqual([]);
  });

  test("main's prepared context loaded: the base is ready at once with main's served records", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-p", transcript_path: "/t/sess-p.jsonl" });
    await harness.dispatch("session.append", mainRow("p0", "user", [{ type: "text", text: "first" }], "prompt"));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false }); // main pins: its context loads
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-p", null));
    expect(mainStorage?.sharedPrepared).not.toBeNull();
    await dispatchMainRows("toolu_P");
    mainStorage?.ledger.append("graph_delta", { n: "pre-fork" }, "769d7cbd");
    harness.setAgentRoster([{ id: "fp", type: "fork" }]);
    await harness.dispatch("session.append", {
      ...mainRow("fp-1", "assistant", [spawnBlock("toolu_P")]),
      agentId: "fp",
    });
    const state = forkStateOf(hostState.conversationKey("sess-p", "fp"));
    if (state?.status !== "ready") throw new Error(`ready at once expected, got ${state?.status}`);
    expect(state.base.rows.map((r) => r.uuid)).toEqual(["p0", "u0", "769d7cbd"]);
    const payloads = state.base.records.map((r) => (r.payload as { n?: string } | null)?.n);
    expect(payloads).toContain("pre-fork");
  });

  test("main's records not loaded yet: the base waits for its ledger fold and holds only pre-fork records", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-w", transcript_path: "/t/sess-w.jsonl" });
    await dispatchMainRows("toolu_W");
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-w", null));
    if (mainStorage === undefined) throw new Error("main storage resident");
    mainStorage.ledger.append("graph_delta", { n: "flushed" }, "u0");
    await mainStorage.ledger.flush();
    mainStorage.ledger.append("graph_delta", { n: "buffered" }, "769d7cbd");
    mainStorage.sharedPrepared = null; // the parent's prepared context is still loading
    harness.setAgentRoster([{ id: "fw", type: "fork" }]);
    await harness.dispatch("session.append", {
      ...mainRow("fw-1", "assistant", [spawnBlock("toolu_W")]),
      agentId: "fw",
    });
    const key = hostState.conversationKey("sess-w", "fw");
    expect(forkStateOf(key)).toMatchObject({ status: "pending", point: { parentLastUuid: "769d7cbd" } });
    mainStorage.ledger.append("graph_delta", { n: "post-fork" }, "after");
    await settle();
    const state = forkStateOf(key);
    if (state?.status !== "ready") throw new Error(`ready expected, got ${state?.status}`);
    const payloads = state.base.records
      .filter((r) => r.kind === "graph_delta")
      .map((r) => (r.payload as { n?: string }).n);
    expect(payloads).toContain("flushed");
    expect(payloads).toContain("buffered");
    expect(payloads).not.toContain("post-fork");
  });

  test("later main rows never reach the base (a frozen cut)", async () => {
    const key = await forkOff("sess-z", "fz", "toolu_Z");
    await harness.dispatch(
      "session.append",
      mainRow("after-1", "user", [{ type: "tool_result", tool_use_id: "toolu_Z", content: "done" }], "tool-result"),
    );
    const state = forkStateOf(key);
    if (state?.status !== "ready") throw new Error("ready expected");
    expect(state.base.rows.map((r) => r.uuid)).toEqual(["u0", "769d7cbd"]);
  });

  test("the base survives the loop's per-turn release and goes with the subagent's handoff", async () => {
    const key = await forkOff("sess-l", "fl", "toolu_L");
    const before = forkStateOf(key);
    expect(before?.status).toBe("ready");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fl" });
    expect(getCapture(key)).toBeUndefined(); // the loop's capture was released
    expect(forkStateOf(key)).toBe(before); // the base was not
    await harness.dispatch("classic.SubagentStop", {
      session_id: "sess-l",
      agent_id: "fl",
      agent_transcript_path: "/t/sess-l/subagents/agent-fl.jsonl",
      agent_type: "fork",
      stop_hook_active: false,
    });
    await settle(); // the eviction runs behind the loop's run lock
    expect(forkStateOf(key)).toBeUndefined();
  });

  test("a handoff ahead of the loop's turn end: the turn end's loads are transient until the loop comes back", async () => {
    const key = await forkOff("sess-o", "fo", "toolu_O");
    await harness.dispatch("session.append", {
      ...mainRow("fo-2", "user", [{ type: "text", text: "Your directive: look" }], "prompt"),
      agentId: "fo",
    });
    await harness.dispatch("classic.SubagentStop", {
      session_id: "sess-o",
      agent_id: "fo",
      agent_transcript_path: "/t/sess-o/subagents/agent-fo.jsonl",
      agent_type: "fork",
      stop_hook_active: false,
    });
    await settle();
    expect(isDeparted(key)).toBe(true);
    expect(forkStateOf(key)).toBeUndefined();
    // the loop's turn end still pins (its base is read again), then lets go of it
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fo" });
    await settle();
    expect(forkStateOf(key)).toBeUndefined();
    expect(isDeparted(key)).toBe(true);
    // the resumed loop's first conversation row: it is back
    await harness.dispatch("session.append", {
      ...mainRow("fo-3", "user", [{ type: "text", text: "and one more" }], "prompt"),
      agentId: "fo",
    });
    expect(isDeparted(key)).toBe(false);
  });

  test("a stop of session-owl's own stage agent leaves no departed mark", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-y", transcript_path: "/t/sess-y.jsonl" });
    recordSpawn("owl-stage-1", { stage: "observe" });
    try {
      await harness.dispatch("classic.SubagentStop", {
        session_id: "sess-y",
        agent_id: "owl-stage-1",
        agent_transcript_path: "/t/sess-y/subagents/agent-owl-stage-1.jsonl",
        agent_type: "session-owl:observe",
        stop_hook_active: false,
      });
      expect(isDeparted("sess-y|owl-stage-1")).toBe(false);
    } finally {
      forgetSpawn("owl-stage-1");
    }
  });

  test("a session's family claims go with the session", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-zc", transcript_path: "/t/sess-zc.jsonl" });
    familyClaimsFor("sess-zc", "sess-zc").claim(["x1"]);
    expect(familyClaimsFor("sess-zc", "probe").heldElsewhere(["x1"])?.key).toBe("sess-zc");
    await harness.dispatch("session.end", { reason: "exit" });
    expect(familyClaimsFor("sess-zc", "probe").heldElsewhere(["x1"])).toBeNull();
  });

  test("a loop that never served a conversation leaves no departed mark past its session", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-q", transcript_path: "/t/sess-q.jsonl" });
    // a stop of a loop no conversation was ever ensured for (a stage run, another mod's loop)
    await harness.dispatch("classic.SubagentStop", {
      session_id: "sess-q",
      agent_id: "stage-run",
      agent_transcript_path: "/t/sess-q/subagents/agent-stage-run.jsonl",
      agent_type: "general-purpose",
      stop_hook_active: false,
    });
    await settle();
    expect(isDeparted("sess-q|stage-run")).toBe(true);
    await harness.dispatch("session.end", { reason: "exit" });
    expect(isDeparted("sess-q|stage-run")).toBe(false);
  });
});
