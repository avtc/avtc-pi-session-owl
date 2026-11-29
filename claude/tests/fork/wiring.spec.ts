// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The capture body's fork step through the register handlers: a fork loop's
// first row resolves its base against the main conversation's captured rows
// (the reference line in the fork transcript cross-checks); a fresh subagent
// and a machinery loop never register as forks.
import { beforeEach, describe, expect, test } from "vitest";
import { getCapture } from "../../host/capture/append-handler.js";
import { forkStateOf } from "../../host/fork/registry.js";
import * as hostState from "../../host/state.js";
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
      status: "detected",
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
      status: "detected",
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
