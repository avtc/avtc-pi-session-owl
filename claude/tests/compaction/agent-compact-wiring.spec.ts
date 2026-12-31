// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The owl_compact wiring through the registered hooks: the tool.call serve
// (main conversation schedules, a subagent loop is refused) and the
// turn.complete fire (an answered turn compacts with the notes; an
// interrupted or failed turn drops the request — no compaction, no
// continuation).

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearPendingCompactForSession,
  OWL_COMPACT_SCHEDULED_TEXT,
  peekPendingCompact,
} from "../../core/src/compaction/agent-compact-core.js";
import { OWL_COMPACT_NOTES_KEPT_TEXT, OWL_COMPACT_SUBAGENT_TEXT } from "../../host/compaction/agent-compact.js";
import { OWL_COMPACT_FULL_NAME } from "../../host/compaction/agent-compact-spec.js";
import * as state from "../../host/state.js";
import { createHarness } from "../helpers/harness.js";

const SESSION = "sess-ac-wiring";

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

afterEach(() => {
  clearPendingCompactForSession(SESSION);
});

/** Let the deferred fire (the timer lane) run. */
async function settleTimers(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

describe("owl_compact serve", () => {
  test("the main conversation schedules", async () => {
    const out = await h.dispatch("tool.call", {
      tool: OWL_COMPACT_FULL_NAME,
      tool_use_id: "u-ac1",
      continue_notes: "the plan",
    });
    expect(out).toEqual({ result: OWL_COMPACT_SCHEDULED_TEXT });
    expect(peekPendingCompact(SESSION)?.notes).toBe("the plan");
  });

  test("a subagent's notes are kept under its own conversation, and fire nothing at its turn end", async () => {
    const out = await h.dispatch("tool.call", {
      tool: OWL_COMPACT_FULL_NAME,
      tool_use_id: "u-ac2",
      agentId: "ag-1",
      continue_notes: "the plan",
    });
    expect(out).toEqual({ result: OWL_COMPACT_NOTES_KEPT_TEXT });
    expect(peekPendingCompact(`${SESSION}|ag-1`)?.notes).toBe("the plan");
    await h.dispatch("turn.complete", {
      agentId: "ag-1",
      turnId: "a-1",
      reason: "answer",
      answer: "",
      isAborted: false,
    });
    await h.dispatch("turn.complete", { turnId: "t-1", reason: "answer", answer: "done", isAborted: false });
    await settleTimers();
    expect(h.sessionCompacts).toEqual([]);
    expect(peekPendingCompact(`${SESSION}|ag-1`)?.notes).toBe("the plan");
  });

  test("with session-owl off for subagents the call is refused", async () => {
    state.setOwlSubagentMode("disabled");
    const out = await h.dispatch("tool.call", {
      tool: OWL_COMPACT_FULL_NAME,
      tool_use_id: "u-ac2b",
      agentId: "ag-1",
      continue_notes: "the plan",
    });
    expect(out).toEqual({ deny: OWL_COMPACT_SUBAGENT_TEXT });
    expect(peekPendingCompact(`${SESSION}|ag-1`)).toBeNull();
  });
});

describe("owl_compact fire at turn.complete", () => {
  async function schedule(): Promise<void> {
    await h.dispatch("tool.call", { tool: OWL_COMPACT_FULL_NAME, tool_use_id: "u-ac3", continue_notes: "the plan" });
  }

  test("an answered turn compacts with the notes as the instructions", async () => {
    await schedule();
    await h.dispatch("turn.complete", { reason: "answer", answer: "done", isAborted: false });
    await vi.waitFor(() => expect(h.sessionCompacts).toEqual([{ instructions: "the plan" }]));
  });

  /** Rows that cross the observer threshold at the next boundary (the
   *  boundary-trigger recipe: initial prompt, unobserved mass, a real round).
   *  Unique ids per test: the boundary gate remembers the last assistant row
   *  it fired on across harnesses. */
  async function unobservedRound(tag: string): Promise<void> {
    await h.dispatch("session.append", {
      uuid: `${tag}1`,
      parentUuid: null,
      door: "prompt",
      origin: { kind: "composer" },
      message: { type: "user", content: [{ type: "text", text: "hello owl" }] },
    });
    await h.dispatch("session.append", {
      uuid: `${tag}2`,
      parentUuid: `${tag}1`,
      door: "prompt",
      origin: { kind: "composer" },
      message: { type: "user", content: [{ type: "text", text: `remember ${"x".repeat(20000)}` }] },
    });
    await h.dispatch("session.append", {
      uuid: `${tag}3`,
      parentUuid: `${tag}2`,
      door: "prompt",
      origin: { kind: "composer" },
      message: { type: "assistant", content: [{ type: "text", text: "noted" }] },
    });
    h.sessionApi.set([]);
  }

  test("the boundary that fires the compaction launches no background stage (the gate observes those rows)", async () => {
    await unobservedRound("fire-");
    await schedule();
    await h.dispatch("turn.complete", { reason: "answer", answer: "done", isAborted: false });
    await vi.waitFor(() => expect(h.sessionCompacts).toEqual([{ instructions: "the plan" }]));
    await settleTimers();
    // the harness's compact call runs no gate: any spawn here would be the
    // boundary's own observer racing the compaction for the lock
    expect(h.spawned.calls).toEqual([]);
  });

  test("the same boundary without a pending compaction launches the observer", async () => {
    await unobservedRound("ctrl-");
    await h.dispatch("turn.complete", { reason: "answer", answer: "done", isAborted: false });
    await vi.waitFor(() => expect(h.spawned.calls.length).toBeGreaterThan(0), { timeout: 3000, interval: 25 });
    expect(String((h.spawned.calls[0] as Record<string, unknown>).subagentType ?? "")).toContain("observe");
  });

  test("a queued turn that took the boundary first defers the compaction to the next answered boundary", async () => {
    await schedule();
    h.rejectNextCompact("session-owl: $.session.compact: a turn is in flight; the conversation compacts between turns");
    await h.dispatch("turn.complete", { reason: "answer", answer: "done", isAborted: false });
    await settleTimers();
    expect(h.sessionCompacts).toEqual([]);
    expect(h.promptSubmits).toEqual([]);
    expect(peekPendingCompact(SESSION)?.notes).toBe("the plan");
    // the queued turn (a background task's notification) answers — its
    // boundary fires the kept request, and the continuation follows
    await h.dispatch("turn.complete", { reason: "answer", answer: "seen", isAborted: false });
    await vi.waitFor(() => expect(h.sessionCompacts).toEqual([{ instructions: "the plan" }]));
    await vi.waitFor(() => expect(h.promptSubmits.length).toBe(1), { timeout: 3000, interval: 25 });
  });

  /** Open a turn the way the engine does: its row, then turn.start. */
  async function openTurn(turnId: string, text: string, door: string, origin: Record<string, unknown>): Promise<void> {
    await h.dispatch("session.append", {
      uuid: `row-${turnId}`,
      parentUuid: null,
      door,
      origin,
      message: { type: "user", role: "user", content: [{ type: "text", text }] },
    });
    await h.dispatch("turn.start", { turnId, text });
  }

  test.each([
    ["a background task's notification", "prompt", { kind: "task-notification" }],
    ["another session's message", "prompt", { kind: "peer" }],
    ["a teammate's message", "note", { kind: "engine" }],
  ])("%s that took the boundary yields it: cancel, compact, continue", async (_name, door, origin) => {
    await schedule();
    h.rejectNextCompact(
      "session-owl: $.session.compact: a turn is running (t-2); the conversation compacts between turns, so call it from turn.complete or later",
    );
    await h.dispatch("turn.complete", { turnId: "t-1", reason: "answer", answer: "done", isAborted: false });
    await openTurn("t-2", "a delivery", door, origin);
    expect(h.turnAborts.calls).toEqual([{ turnId: "t-2" }]);
    expect(h.sessionCompacts).toEqual([]);
    await h.dispatch("turn.complete", { turnId: "t-2", reason: "aborted", answer: "", isAborted: true });
    await vi.waitFor(() => expect(h.sessionCompacts).toEqual([{ instructions: "the plan" }]));
    await vi.waitFor(() => expect(h.promptSubmits.length).toBe(1), { timeout: 3000, interval: 25 });
  });

  test("a turn the person opened is never cancelled: it runs, and its boundary compacts", async () => {
    await schedule();
    h.rejectNextCompact("session-owl: $.session.compact: a turn is in flight; the conversation compacts between turns");
    await h.dispatch("turn.complete", { turnId: "t-1", reason: "answer", answer: "done", isAborted: false });
    await settleTimers(); // the refusal answers long before a person's turn ends
    await openTurn("t-2", "one more thing", "prompt", { kind: "composer" });
    expect(h.turnAborts.calls).toEqual([]);
    await h.dispatch("turn.complete", { turnId: "t-2", reason: "answer", answer: "sure", isAborted: false });
    await vi.waitFor(() => expect(h.sessionCompacts).toEqual([{ instructions: "the plan" }]));
  });

  test("without a pending request a delivery's turn runs", async () => {
    await openTurn("t-2", "a delivery", "prompt", { kind: "task-notification" });
    expect(h.turnAborts.calls).toEqual([]);
  });

  test("a delivery's turn after the compaction does not take the continuation's place", async () => {
    await schedule();
    await h.dispatch("turn.complete", { turnId: "t-1", reason: "answer", answer: "done", isAborted: false });
    await vi.waitFor(() => expect(h.sessionCompacts).toHaveLength(1));
    clearPendingCompactForSession(SESSION); // the harness's compact runs no takeover
    await openTurn("t-2", "a delivery", "prompt", { kind: "task-notification" });
    await vi.waitFor(() => expect(h.promptSubmits.length).toBe(1), { timeout: 3000, interval: 25 });
  });

  test.each(["aborted", "error", "refusal"])(
    "a turn that ended %s drops the request — no compaction, no continuation",
    async (reason) => {
      await schedule();
      await h.dispatch("turn.complete", { reason, answer: "", isAborted: reason === "aborted" });
      await settleTimers();
      expect(h.sessionCompacts).toEqual([]);
      expect(h.promptSubmits).toEqual([]);
      expect(peekPendingCompact(SESSION)).toBeNull();
    },
  );
});

describe("the compaction reminder after a model step", () => {
  // the shipped setting: 70K before the window is full
  const main = (held: string) =>
    `The context holds ${held} of 1M tokens. Please schedule a compaction with owl_compact at a moment that suits your work.`;
  const note = (text: string, agentId?: string) => ({
    message: { type: "user", content: [{ type: "text", text }] },
    ...(agentId === undefined ? {} : { agentId }),
  });
  const step = (index: number) => h.dispatch("turn.step", { turnId: "t-1", index, model: "m" });

  test("the step that reaches the setting appends one note; a compaction arms the next", async () => {
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(929_999);
    await step(0);
    expect(h.sessionAppends).toEqual([]);
    h.sessionUsageApi.setTokens(930_000);
    await step(1);
    await step(2);
    expect(h.sessionAppends).toEqual([note(main("930K"))]);
    h.sessionUsageApi.setTokens(40_000);
    await step(3);
    h.sessionUsageApi.setTokens(950_000);
    await step(4);
    expect(h.sessionAppends).toEqual([note(main("930K")), note(main("950K"))]);
  });

  test("a failed context read stays quiet", async () => {
    h.sessionUsageApi.set(null, new Error("no reading"));
    await step(0);
    expect(h.sessionAppends).toEqual([]);
  });

  /** A subagent's step whose request was answered over `tokens` by `model`. */
  async function agentStep(model: string, tokens: number): Promise<void> {
    const usage = {
      model,
      input_tokens: 10,
      cache_read_input_tokens: tokens - 30,
      cache_creation_input_tokens: 10,
      output_tokens: 10,
    };
    // the harness hands the event back as the step's result
    await h.dispatch("turn.step", { turnId: "a-1", index: 0, model, agentId: "ag-1", usage });
  }

  test("a subagent on the main conversation's model is asked for its notes, in its own conversation", async () => {
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(50_000);
    await step(0); // the main loop names the session's model and its window
    await agentStep("m", 900_000);
    expect(h.sessionAppends).toEqual([]);
    await agentStep("m", 940_000);
    await agentStep("m", 945_000);
    expect(h.sessionAppends).toEqual([
      note(
        "The context holds 940K of 1M tokens and compacts automatically when it fills up. Please leave your continue notes with owl_compact at a moment that suits your work.",
        "ag-1",
      ),
    ]);
  });

  test("a subagent on another model counts from the window configured for it", async () => {
    h.settingsApi.set({ modelSettings: { "other-model": { autoCompactWindow: 500_000 } } });
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(50_000);
    await step(0);
    await agentStep("other-model", 429_000);
    expect(h.sessionAppends).toEqual([]);
    await agentStep("other-model", 440_000);
    expect(h.sessionAppends).toEqual([
      note(
        "The context holds 440K of 500K tokens and compacts automatically when it fills up. Please leave your continue notes with owl_compact at a moment that suits your work.",
        "ag-1",
      ),
    ]);
  });

  test("the main conversation counts from a lower configured window, not the model's own", async () => {
    h.settingsApi.set({ modelSettings: { m: { autoCompactWindow: 500_000 } } });
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(440_000);
    await step(0);
    expect(h.sessionAppends).toEqual([note(main("440K").replace("1M", "500K"))]);
  });

  test("another model's window is unknown when none is configured: nothing to count back from", async () => {
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(50_000);
    await step(0);
    await agentStep("other-model", 940_000);
    expect(h.sessionAppends).toEqual([]);
  });

  test("with session-owl off for subagents none is asked", async () => {
    state.setOwlSubagentMode("disabled");
    h.sessionUsageApi.set(1_000_000);
    h.sessionUsageApi.setTokens(50_000);
    await step(0);
    await agentStep("m", 940_000);
    expect(h.sessionAppends).toEqual([]);
  });
});
