// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A fork loop serves its base through the register handlers: its first row
// chains to the fork point, its branch is the parent's rows through the
// point plus its own, its graph holds the parent's observations (the parent's
// initial prompt included — the fork captures none of its own), its writes
// land in its own directory only, and a later turn's re-created storage
// serves the same base again.
import { beforeEach, describe, expect, test } from "vitest";
import { O_INITIAL_PROMPT } from "../../core/src/types.js";
import { getBinding } from "../../host/runs/bind.js";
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

function row(uuid: string, type: "user" | "assistant", content: unknown[], door = "assistant") {
  return { uuid, door, origin: { kind: type === "user" ? "composer" : "model" }, message: { type, content } };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

/** Main captures its initial prompt (its context loads at that pin), then
 *  works up to the spawning message; the fork's first two rows follow. */
async function forkFamily(sessionId: string, agentId: string): Promise<{ forkKey: string; mainDir: string }> {
  await harness.dispatch("classic.SessionStart", { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl` });
  await harness.dispatch("session.append", row("p0", "user", [{ type: "text", text: "Build the demo" }], "prompt"));
  await harness.dispatch("turn.complete", { answer: "ok", isAborted: false });
  await harness.dispatch(
    "session.append",
    row("r0", "user", [{ type: "tool_result", tool_use_id: "t0", content: "ok" }], "tool-result"),
  );
  await harness.dispatch("session.append", row("a1", "assistant", [{ type: "thinking", thinking: "a" }]));
  await harness.dispatch("session.append", row("a2", "assistant", [spawnBlock(`toolu_${agentId}`)]));
  harness.setAgentRoster([{ id: agentId, type: "fork" }]);
  await harness.dispatch("session.append", {
    ...row(`${agentId}-1`, "assistant", [spawnBlock(`toolu_${agentId}`)]),
    agentId,
  });
  await harness.dispatch("session.append", {
    ...row(`${agentId}-2`, "user", [{ type: "text", text: "Your directive: look around" }], "prompt"),
    agentId,
  });
  await settle();
  const configDir = hostState.getCachedConfigDir();
  if (configDir === null) throw new Error("config dir resolved");
  return {
    forkKey: hostState.conversationKey(sessionId, agentId),
    mainDir: hostState.sessionDirPath(configDir, sessionId, null),
  };
}

async function filesUnder(dir: string): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  for (const p of harness
    .fsPaths()
    .filter((path) => path.startsWith(`${dir}/`))
    .sort()) {
    out.set(p, await harness.fsRead(p));
  }
  return out;
}

describe("fork serving — the base ahead of the fork's own state", () => {
  test("the first row chains to the fork point; the branch is the parent's rows through it plus the fork's", async () => {
    const { forkKey } = await forkFamily("sess-a", "fa");
    const storage = peekSessionStorage(forkKey);
    expect(storage?.mirror.rowByUuid("fa-1")?.parentUuid).toBe("r0");
    expect(storage?.mirror.servedBranch("fa-2")).toEqual(["p0", "r0", "fa-1", "fa-2"]);
    const binding = getBinding(forkKey, "sess-a", "fa");
    await binding.pinCore();
    expect(binding.branch().map((e) => e.id)).toEqual(["p0", "r0", "fa-1", "fa-2"]);
  });

  test("the fork's graph holds the parent's initial prompt; the fork captures none of its own", async () => {
    const { forkKey } = await forkFamily("sess-b", "fb");
    const binding = getBinding(forkKey, "sess-b", "fb");
    expect(await binding.captureInitialPromptForTurn()).toBeNull();
    const prompt = binding.graph()?.observations.get(O_INITIAL_PROMPT);
    expect(prompt?.summary).toBe("Build the demo");
    expect(prompt?.sourceEntryIds).toEqual(["p0"]);
  });

  test("the fork writes into its own directory only: the parent's directory stays byte-identical", async () => {
    const { forkKey, mainDir } = await forkFamily("sess-c", "fc");
    const before = await filesUnder(mainDir);
    expect(before.size).toBeGreaterThan(0);
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fc" });
    await settle();
    expect(await filesUnder(mainDir)).toEqual(before);
    const forkDir = peekSessionStorage(forkKey)?.dir ?? hostState.sessionDirPath("/cfg", "sess-c", "fc");
    const forkFiles = await filesUnder(forkDir);
    const batches = [...forkFiles].filter(([p]) => /\/m\d+-[^/]*\.jsonl$/.test(p)).map(([, text]) => text ?? "");
    expect(batches.join("")).toContain('"uuid":"fc-1"');
    expect(batches.join("")).not.toContain('"uuid":"p0"'); // inherited rows are never flushed here
  });

  test("a later turn's re-created storage serves the same base; its first row bridges to the previous turn", async () => {
    const { forkKey } = await forkFamily("sess-d", "fd");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fd" });
    expect(peekSessionStorage(forkKey)).toBeUndefined(); // released with the loop's turn
    await harness.dispatch("session.append", {
      ...row("fd-3", "user", [{ type: "text", text: "and one more thing" }], "prompt"),
      agentId: "fd",
    });
    expect(peekSessionStorage(forkKey)?.mirror.rowByUuid("fd-3")?.parentUuid).not.toBe("r0");
    const binding = getBinding(forkKey, "sess-d", "fd");
    await binding.pinCore();
    expect(binding.branch().map((e) => e.id)).toEqual(["p0", "r0", "fd-1", "fd-2", "fd-3"]);
    expect(binding.graph()?.observations.get(O_INITIAL_PROMPT)?.summary).toBe("Build the demo");
    expect(await binding.captureInitialPromptForTurn()).toBeNull();
  });
});
