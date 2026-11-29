// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The consumers of a fork's state through the register handlers: the fork's
// compaction cuts over its branch (the parent's rows through the fork point
// plus its own — the shape of the messages the engine compacts), observes the
// inherited stretch it swallows and answers with the parent's memory; the
// snapshot, the Builder's and the Selector's records land in the fork's
// directory only; owl_recall from the fork resolves the parent's ids and
// renders their details from the base rows.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { O_INITIAL_PROMPT } from "../../core/src/types.js";
import { OWL_RECALL_FULL_NAME } from "../../host/recall/spec.js";
import { getStageRun } from "../../host/stage/runs.js";
import * as hostState from "../../host/state.js";
import { peekSessionStorage } from "../../host/storage/session-storage.js";
import { createHarness } from "../helpers/harness.js";

const harness = createHarness();

/** The settings every test runs under: the gate always runs its Builder pass
 *  and keeps only the newest message. */
const SETTINGS = { builderSkipWithinBudget: false, keepRecentTokens: 1 };

beforeEach(async () => {
  harness.env.set("CLAUDE_SETTINGS_SESSION_OWL", JSON.stringify(SETTINGS));
  harness.scriptSpawns(null);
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

/** Main captures its initial prompt, then works up to the spawning message;
 *  the fork's first two rows follow. */
async function forkFamily(sessionId: string, agentId: string): Promise<{ forkDir: string; mainDir: string }> {
  await harness.dispatch("classic.SessionStart", { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl` });
  await harness.dispatch("session.append", row("p0", "user", [{ type: "text", text: "Build the demo" }], "prompt"));
  await harness.dispatch("turn.complete", { answer: "ok", isAborted: false });
  await harness.dispatch(
    "session.append",
    row(
      "r0",
      "user",
      [{ type: "tool_result", tool_use_id: "t0", content: "the demo scaffold is ready" }],
      "tool-result",
    ),
  );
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
    forkDir: hostState.sessionDirPath(configDir, sessionId, agentId),
    mainDir: hostState.sessionDirPath(configDir, sessionId, null),
  };
}

/** The messages the engine compacts for the fork: the parent's view through
 *  the fork point, then the fork's own rows. */
const FORK_MESSAGES = [
  { role: "user", text: "Build the demo", toolUses: [] },
  { role: "user", text: "the demo scaffold is ready", toolUses: [] },
  { role: "assistant", text: "", toolUses: [{ name: "Agent" }] },
  { role: "user", text: "Your directive: look around", toolUses: [] },
];

/** The store files under a directory (the session's conflict timeline, which
 *  every conversation's compaction writes into the main directory, aside). */
async function filesUnder(dir: string): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  for (const p of harness
    .fsPaths()
    .filter((path) => path.startsWith(`${dir}/`) && !/\/timeline-[^/]*\.jsonl$/.test(path))
    .sort()) {
    out.set(p, await harness.fsRead(p));
  }
  return out;
}

/** The kinds (and payloads) of the ledger records under a directory. */
async function ledgerRecordsUnder(dir: string): Promise<Array<{ kind: string; payload: unknown }>> {
  const out: Array<{ kind: string; payload: unknown }> = [];
  for (const [p, text] of await filesUnder(dir)) {
    if (!/\/ledger-[^/]*\.jsonl$/.test(p)) continue;
    for (const line of (text ?? "").split("\n")) {
      if (line.trim() === "") continue;
      const record = JSON.parse(line) as { kind: string; payload: unknown };
      out.push({ kind: record.kind, payload: record.payload });
    }
  }
  return out;
}

/** Run `act` for every spawned stage agent whose type names `stage`, once its
 *  stage run is registered (the tool calls need the run). */
function scriptStage(stage: string, act: (agentId: string) => Promise<void>): void {
  harness.scriptSpawns(async (agentId, input) => {
    if (!String(input.subagentType).includes(`:${stage}`)) return;
    await vi.waitFor(() => expect(getStageRun(agentId)).toBeDefined(), { timeout: 2000, interval: 5 });
    await act(agentId);
  });
}

const stageTool = (agentId: string, short: string, args: Record<string, unknown>) =>
  harness.dispatch("tool.call", { tool: `mcp__session-owl__${short}`, agentId, ...args });

type Answer = { messages: Array<{ role: string; text: string }> };

describe("a fork's compaction", () => {
  test("cuts at the fork's own newest row, observes the inherited stretch and answers with the parent's memory", async () => {
    const { mainDir } = await forkFamily("sess-k1", "fk");
    const mainBefore = await filesUnder(mainDir);
    const spawnsBefore = harness.spawned.calls.length;
    const result = (await harness.dispatch("session.compact", {
      trigger: "auto",
      agentId: "fk",
      messages: FORK_MESSAGES,
    })) as Answer;
    expect(result.messages.map((m) => m.text.slice(0, 8))).toEqual(["# Memory", "Your dir"]);
    // the kept message maps onto the fork's own newest row (tail correspondence)
    const lines: string[] = [];
    for (const p of harness.fsPaths().filter((path) => path.startsWith(`${mainDir}/timeline-`))) {
      lines.push(...((await harness.fsRead(p)) ?? "").split("\n"));
    }
    const answers = lines.filter((l) => l.includes('"compact-answer"'));
    expect(answers.map((l) => (JSON.parse(l) as { cut?: string }).cut)).toEqual(["fk-2"]);
    // the parent's initial prompt rides the fork's summary
    expect(result.messages[0]?.text).toContain("Build the demo");
    // the swallowed block — the inherited rows included — went to the Observer
    const observed = harness.spawned.calls
      .slice(spawnsBefore)
      .filter((c) => String(c.subagentType).includes(":observe"))
      .map((c) => String(c.prompt));
    expect(observed.join("\n")).toContain("the demo scaffold is ready");
    expect(observed.join("\n")).not.toContain("Your directive");
    await settle();
    expect(await filesUnder(mainDir)).toEqual(mainBefore);
  });

  test("imports what main observed of the shared stretch since the fork instead of observing it again", async () => {
    const { forkDir } = await forkFamily("sess-k6", "fj");
    // main observes the stretch it shares with the fork after the fork point
    // (the Observer's gap starts past the captured initial prompt)
    const main = peekSessionStorage("sess-k6");
    if (main === undefined) throw new Error("main storage resident");
    main.ledger.append(
      "observation",
      {
        coversFromId: "r0",
        coversUpToId: "r0",
        records: [
          {
            id: "o1",
            summary: "main saw the scaffold",
            importance: "med",
            sourceEntryIds: ["r0"],
            timestamp: "2026-11-29T00:00:00.000Z",
            parentNode: "n1",
          },
        ],
        tokenCount: 1,
      },
      "a2",
    );
    const spawnsBefore = harness.spawned.calls.length;
    await harness.dispatch("session.compact", { trigger: "auto", agentId: "fj", messages: FORK_MESSAGES });
    await settle();
    const observed = harness.spawned.calls
      .slice(spawnsBefore)
      .filter((c) => String(c.subagentType).includes(":observe"))
      .map((c) => String(c.prompt));
    expect(observed.join("\n")).not.toContain("the demo scaffold is ready"); // imported, not observed
    const imported = (await ledgerRecordsUnder(forkDir)).filter(
      (r) => r.kind === "observation" && JSON.stringify(r.payload).includes("main saw the scaffold"),
    );
    expect(imported).toHaveLength(1);
    expect(imported[0]?.payload).toMatchObject({ coversFromId: "r0", coversUpToId: "r0" });
  });

  test("the snapshot and the summary record land in the fork's directory only", async () => {
    const { forkDir, mainDir } = await forkFamily("sess-k2", "fl");
    await harness.dispatch("session.compact", { trigger: "auto", agentId: "fl", messages: FORK_MESSAGES });
    // the summary record rides the fork's next flush (its turn end)
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fl" });
    await settle();
    const forkKinds = (await ledgerRecordsUnder(forkDir)).map((r) => r.kind);
    expect(forkKinds).toContain("snapshot");
    expect(forkKinds).toContain("summary");
    const mainKinds = (await ledgerRecordsUnder(mainDir)).map((r) => r.kind);
    expect(mainKinds).not.toContain("snapshot");
    expect(mainKinds).not.toContain("summary");
  });

  test("the Builder's and the Selector's records land in the fork's ledger only", async () => {
    harness.env.set("CLAUDE_SETTINGS_SESSION_OWL", JSON.stringify({ ...SETTINGS, renderMode: "selected-root" }));
    await harness.load();
    harness.env.set("CLAUDE_CONFIG_DIR", "/cfg");
    const { forkDir, mainDir } = await forkFamily("sess-k3", "fm");
    const mainBefore = await filesUnder(mainDir);
    const staged: string[] = [];
    harness.scriptSpawns(async (agentId, input) => {
      const type = String(input.subagentType);
      if (!type.includes(":build") && !type.includes(":select")) return;
      await vi.waitFor(() => expect(getStageRun(agentId)).toBeDefined(), { timeout: 2000, interval: 5 });
      if (type.includes(":build")) {
        await stageTool(agentId, "mkdir", { summary: "the fork's own folder", importance: "med" });
        staged.push("build");
      } else staged.push("select");
      await stageTool(agentId, "try_finish", {});
    });
    const result = (await harness.dispatch("session.compact", {
      trigger: "auto",
      agentId: "fm",
      messages: FORK_MESSAGES,
    })) as Answer;
    expect(result.messages[0]?.text.startsWith("# Memory")).toBe(true);
    expect(staged).toEqual(expect.arrayContaining(["build", "select"]));
    await settle();
    const fork = await ledgerRecordsUnder(forkDir);
    expect(JSON.stringify(fork.filter((r) => r.kind === "graph_delta"))).toContain("the fork's own folder");
    expect(fork.map((r) => r.kind)).toContain("selection");
    expect(await filesUnder(mainDir)).toEqual(mainBefore);
  });
});

describe("owl_recall from a fork", () => {
  test("resolves the parent's ids and renders their details from the base rows", async () => {
    await forkFamily("sess-k4", "fr");
    const out = (await harness.dispatch("tool.call", {
      tool: OWL_RECALL_FULL_NAME,
      tool_use_id: "u-fr1",
      agentId: "fr",
      ids: [O_INITIAL_PROMPT],
      fullDetails: true,
    })) as { result?: string; deny?: string };
    expect(out.deny).toBeUndefined();
    expect(out.result).toContain(O_INITIAL_PROMPT);
    expect(out.result).toContain("Build the demo");
  });

  test("the main conversation never sees the fork's own records", async () => {
    await forkFamily("sess-k5", "fs");
    scriptStage("build", async (agentId) => {
      await stageTool(agentId, "mkdir", { summary: "only the fork knows", importance: "med" });
      await stageTool(agentId, "try_finish", {});
    });
    await harness.dispatch("session.compact", { trigger: "auto", agentId: "fs", messages: FORK_MESSAGES });
    const fromFork = (await harness.dispatch("tool.call", {
      tool: OWL_RECALL_FULL_NAME,
      tool_use_id: "u-fs1",
      agentId: "fs",
      query: "only the fork knows",
    })) as { result?: string };
    expect(fromFork.result).toContain("only the fork knows");
    const fromMain = (await harness.dispatch("tool.call", {
      tool: OWL_RECALL_FULL_NAME,
      tool_use_id: "u-fs2",
      query: "only the fork knows",
    })) as { result?: string };
    expect(fromMain.result).toBe("No matches.");
  });
});
