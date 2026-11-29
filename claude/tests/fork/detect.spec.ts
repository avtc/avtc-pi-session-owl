// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Fork detection over captured rows: the spawn shape, the fork point (the
// spawning message excluded), the engine's reference line, and the
// resolution between the two — the live probe's row shapes.
import { describe, expect, test } from "vitest";
import type { ClaudeRow } from "../../host/capture/grouper.js";
import {
  type ForkPointSource,
  forkPointIn,
  forkSpawnOf,
  forkTranscriptPath,
  isConversationRow,
  type ParentCandidate,
  parseForkContextRef,
  resolveForkPoint,
} from "../../host/fork/detect.js";
import type { MirroredRow } from "../../host/storage/mirror.js";

type Blocks = Record<string, unknown>[];

function row(uuid: string, parentUuid: string | null, type: "user" | "assistant", content: Blocks): ClaudeRow {
  return {
    uuid,
    parentUuid,
    door: type === "user" ? "tool-result" : "assistant",
    origin: { kind: type === "user" ? "tool" : "model" },
    message: { type, role: type, content },
  } as unknown as ClaudeRow;
}

const forkSpawnBlock = (id: string) => ({
  type: "tool_use",
  id,
  name: "Agent",
  input: { description: "probe", subagent_type: "fork", prompt: "do the thing" },
});

function source(rows: readonly ClaudeRow[]): ForkPointSource {
  const byUuid = new Map<string, MirroredRow>(
    rows.map((r) => [r.uuid, { uuid: r.uuid, parentUuid: r.parentUuid, row: r }] as const),
  );
  return {
    arrivalOrder: () => rows.map((r) => r.uuid),
    rowByUuid: (uuid) => byUuid.get(uuid),
  };
}

/** The live probe's main rows around the spawn: the tool_result before the
 *  spawning message, two thinking rows and the tool_use row of that message. */
function probeMainRows(toolUseId = "toolu_X"): ClaudeRow[] {
  return [
    row("6a11aa00", null, "user", [{ type: "text", text: "first prompt" }]),
    row("769d7cbd", "6a11aa00", "user", [{ type: "tool_result", tool_use_id: "toolu_prev", content: "ok" }]),
    row("4e19e586", "769d7cbd", "assistant", [{ type: "thinking", thinking: "plan" }]),
    row("46d07dbf", "4e19e586", "assistant", [{ type: "thinking", thinking: "more" }]),
    row("d34984bb", "46d07dbf", "assistant", [forkSpawnBlock(toolUseId)]),
  ];
}

describe("forkSpawnOf — a fork loop's first row", () => {
  test("the probe's fork row 1 (an Agent tool_use with subagent_type fork) is a spawn", () => {
    expect(forkSpawnOf(row("95a082a5", null, "assistant", [forkSpawnBlock("toolu_X")]))).toEqual({
      toolUseId: "toolu_X",
    });
  });

  test("a fresh subagent's first row (its prompt) is not a spawn", () => {
    expect(forkSpawnOf(row("p1", null, "user", [{ type: "text", text: "a fresh task" }]))).toBeNull();
  });

  test("an Agent tool_use for another subagent type is not a fork spawn", () => {
    const fresh = { ...forkSpawnBlock("toolu_Y"), input: { subagent_type: "general-purpose", prompt: "x" } };
    expect(forkSpawnOf(row("a1", null, "assistant", [fresh]))).toBeNull();
  });

  test("a user row never spawns, whatever its blocks", () => {
    expect(forkSpawnOf(row("u1", null, "user", [forkSpawnBlock("toolu_Z")]))).toBeNull();
  });
});

describe("isConversationRow — a turn of the conversation", () => {
  const through = (door: string, type: "user" | "assistant" | "system") =>
    ({ ...row("x", null, "user", []), door, message: { type, content: [] } }) as unknown as ClaudeRow;

  test("assistant rows and user rows through a conversation door are turns", () => {
    expect(isConversationRow(through("assistant", "assistant"))).toBe(true);
    for (const door of ["prompt", "tool-result", "tool-message", "delivery", "response", "command"]) {
      expect(isConversationRow(through(door, "user"))).toBe(true);
    }
  });

  test("attachments, hook context, notices, queue notifications, notes and meta rows are not", () => {
    for (const door of ["attachment", "hook-context", "notice", "queue", "note"]) {
      expect(isConversationRow(through(door, "user"))).toBe(false);
    }
    expect(isConversationRow(through("prompt", "system"))).toBe(false);
  });
});

describe("forkPointIn — the last parent row before the spawning message", () => {
  test("the probe: the spawning message's rows are excluded, the tool_result before them is the point", () => {
    expect(forkPointIn(source(probeMainRows()), "toolu_X")).toBe("769d7cbd");
  });

  test("a parallel batch in the spawning message (another tool_use row first) still cuts before the message", () => {
    const rows = probeMainRows();
    rows.splice(
      4,
      0,
      row("aa000001", "46d07dbf", "assistant", [{ type: "tool_use", id: "toolu_R", name: "Read", input: {} }]),
    );
    const spawn = rows[5];
    if (spawn !== undefined) rows[5] = { ...spawn, parentUuid: "aa000001" };
    expect(forkPointIn(source(rows), "toolu_X")).toBe("769d7cbd");
  });

  test("an unknown parent edge continues from the nearest earlier arrival (the mirror's chain rule)", () => {
    const rows = probeMainRows().map((r) => (r.uuid === "4e19e586" ? { ...r, parentUuid: "gone-row" } : r));
    expect(forkPointIn(source(rows), "toolu_X")).toBe("769d7cbd");
  });

  test("a mirror without the spawning tool_use answers null", () => {
    expect(forkPointIn(source(probeMainRows()), "toolu_other")).toBeNull();
  });

  test("a spawning message with nothing before it answers null", () => {
    expect(forkPointIn(source([row("only", null, "assistant", [forkSpawnBlock("toolu_X")])]), "toolu_X")).toBeNull();
  });
});

describe("parseForkContextRef — the fork transcript's first line", () => {
  const refLine = JSON.stringify({
    type: "fork-context-ref",
    agentId: "a95a",
    parentSessionId: "sess-1",
    parentLastUuid: "769d7cbd",
    contextLength: 183,
  });

  test("the engine's reference line parses (later lines are ignored)", () => {
    expect(parseForkContextRef(`${refLine}\n{"type":"assistant"}\n`)).toEqual({
      agentId: "a95a",
      parentSessionId: "sess-1",
      parentLastUuid: "769d7cbd",
      contextLength: 183,
    });
  });

  test("any other first line, a torn write, or an empty file answers null", () => {
    expect(parseForkContextRef(`{"type":"user","uuid":"x"}\n${refLine}`)).toBeNull();
    expect(parseForkContextRef('{"type":"fork-context-ref","parentSess')).toBeNull();
    expect(parseForkContextRef("")).toBeNull();
    expect(parseForkContextRef(JSON.stringify({ type: "fork-context-ref", parentSessionId: "s" }))).toBeNull();
  });
});

describe("forkTranscriptPath — beside the session transcript", () => {
  test("a posix session transcript path", () => {
    expect(forkTranscriptPath("/p/proj/sess-1.jsonl", "sess-1", "a95a")).toBe(
      "/p/proj/sess-1/subagents/agent-a95a.jsonl",
    );
  });

  test("a Windows session transcript path keeps its separator", () => {
    expect(forkTranscriptPath("C:\\Users\\u\\.claude\\projects\\p\\s.jsonl", "s", "a1")).toBe(
      "C:\\Users\\u\\.claude\\projects\\p\\s\\subagents\\agent-a1.jsonl",
    );
  });
});

describe("resolveForkPoint — the parent rows and the reference line together", () => {
  const ref = (parentLastUuid: string) => ({
    agentId: "f1",
    parentSessionId: "sess-1",
    parentLastUuid,
    contextLength: 5,
  });
  const main = (): ParentCandidate => ({ key: "sess-1", agentId: null, source: source(probeMainRows()) });

  test("derived alone: the parent holding the spawning tool_use and its derived point", () => {
    expect(resolveForkPoint([main()], "toolu_X", null)).toEqual({
      parentKey: "sess-1",
      parentAgentId: null,
      parentLastUuid: "769d7cbd",
      basis: "derived",
      derivedUuid: "769d7cbd",
      refUuid: null,
    });
  });

  test("an agreeing reference keeps the derived basis", () => {
    expect(resolveForkPoint([main()], "toolu_X", ref("769d7cbd"))?.basis).toBe("derived");
  });

  test("a mismatching reference the parent knows wins", () => {
    const point = resolveForkPoint([main()], "toolu_X", ref("6a11aa00"));
    expect(point?.parentLastUuid).toBe("6a11aa00");
    expect(point?.basis).toBe("ref");
    expect(point?.derivedUuid).toBe("769d7cbd");
  });

  test("a reference row the parent does not know leaves the derived point standing", () => {
    const point = resolveForkPoint([main()], "toolu_X", ref("not-in-the-mirror"));
    expect(point?.parentLastUuid).toBe("769d7cbd");
    expect(point?.basis).toBe("derived");
  });

  test("a fork of a fork: the resident loop holding the spawn is the parent, not main", () => {
    const loopRows = [
      row("f1-a", null, "assistant", [forkSpawnBlock("toolu_outer")]),
      row("f1-b", "f1-a", "user", [{ type: "tool_result", tool_use_id: "toolu_outer", content: "started" }]),
      row("f1-c", "f1-b", "assistant", [forkSpawnBlock("toolu_inner")]),
    ];
    const loop: ParentCandidate = { key: "sess-1|f1", agentId: "f1", source: source(loopRows) };
    const point = resolveForkPoint([main(), loop], "toolu_inner", null);
    expect(point?.parentKey).toBe("sess-1|f1");
    expect(point?.parentAgentId).toBe("f1");
    expect(point?.parentLastUuid).toBe("f1-b");
  });

  test("without the spawning row, the reference alone picks the candidate that knows its row", () => {
    const point = resolveForkPoint([main()], "toolu_missing", ref("769d7cbd"));
    expect(point).toEqual({
      parentKey: "sess-1",
      parentAgentId: null,
      parentLastUuid: "769d7cbd",
      basis: "ref",
      derivedUuid: null,
      refUuid: "769d7cbd",
    });
  });

  test("neither source known: no fork point", () => {
    expect(resolveForkPoint([main()], "toolu_missing", null)).toBeNull();
    expect(resolveForkPoint([main()], "toolu_missing", ref("unknown"))).toBeNull();
    expect(resolveForkPoint([], "toolu_X", null)).toBeNull();
  });
});
