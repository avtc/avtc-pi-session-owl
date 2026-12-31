// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A store that outlasts one wait (a subagent woken right after it handed off
// reads its memory back from disk): the boundary passes quietly and the next
// one captures. A real failure still reaches the person.

import { beforeEach, describe, expect, test, vi } from "vitest";
import { getBinding, StoreLoadingError } from "../../host/runs/bind.js";
import { createHarness } from "../helpers/harness.js";

const SESSION = "sess-slow-store";
let h: ReturnType<typeof createHarness>;

beforeEach(async () => {
  h = createHarness();
  h.env.set("CLAUDE_CONFIG_DIR", "/cfg");
  await h.load();
  await h.dispatch("classic.SessionStart", {
    source: "startup",
    session_id: SESSION,
    transcript_path: `/cfg/projects/p/${SESSION}.jsonl`,
    cwd: "/w",
  });
});

/** The rows the person sees about the capture. */
const shown = () => h.uiLog.filter((line) => !line.startsWith("[debug]") && line.includes("initial-prompt capture"));

const boundaries: readonly [string, string | null, () => Promise<unknown>][] = [
  [
    "a subagent's step",
    "ag-1",
    () => h.dispatch("turn.step", { turnId: "a-1", index: 0, model: "m", agentId: "ag-1" }),
  ],
  [
    "the main conversation's turn end",
    null,
    () => h.dispatch("turn.complete", { turnId: "t-1", reason: "answer", answer: "", isAborted: false }),
  ],
];

describe("the initial-prompt capture over a store that is still loading", () => {
  test.each(boundaries)(
    "%s says nothing to the person, and the next one captures",
    async (_name, agentId, boundary) => {
      const key = agentId === null ? SESSION : `${SESSION}|${agentId}`;
      const capture = vi
        .spyOn(getBinding(key, SESSION, agentId), "captureInitialPromptForTurn")
        .mockRejectedValueOnce(new StoreLoadingError());
      await boundary();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(shown()).toEqual([]);
      await boundary();
      expect(capture).toHaveBeenCalledTimes(2);
    },
  );

  test.each(boundaries)("%s still reports a real failure", async (_name, agentId, boundary) => {
    const key = agentId === null ? SESSION : `${SESSION}|${agentId}`;
    vi.spyOn(getBinding(key, SESSION, agentId), "captureInitialPromptForTurn").mockRejectedValueOnce(
      new Error("disk full"),
    );
    await boundary();
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("disk full");
  });
});
