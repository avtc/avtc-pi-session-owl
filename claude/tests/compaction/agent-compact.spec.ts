// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The Claude owl_compact host: the serve validation + stash, the
// turn-boundary fire (deferred compact call, the continuation prompt on both
// outcomes, the stash cleanup), and the registration-spec drift pin against
// the vendored core texts.

import { describe, expect, it, vi } from "vitest";
import {
  OWL_COMPACT_DESCRIPTION as CORE_OWL_COMPACT_DESCRIPTION,
  OWL_COMPACT_NOTES_DESCRIPTION as CORE_OWL_COMPACT_NOTES_DESCRIPTION,
  clearPendingCompact,
  consumePendingCompact,
  OWL_COMPACT_CONTINUE_PROMPT,
  OWL_COMPACT_DISABLED_TEXT,
  OWL_COMPACT_SCHEDULED_TEXT,
  parseAgentCompactValue,
  peekPendingCompact,
  setPendingCompact,
} from "../../core/src/compaction/agent-compact-core.js";
import {
  type AgentCompactFireDeps,
  clearAgentCompactFiringForSession,
  firePendingAgentCompact,
  OWL_COMPACT_NOTES_KEPT_TEXT,
  OWL_COMPACT_SUBAGENT_TEXT,
  serveOwlCompactCall,
  takeYieldedTurn,
  yieldTurnToPendingCompact,
} from "../../host/compaction/agent-compact.js";
import {
  OWL_COMPACT_FULL_NAME,
  OWL_COMPACT_INPUT_SCHEMA,
  OWL_COMPACT_TOOL_DESCRIPTION,
  owlCompactDeferredToolSpec,
  owlCompactToolSpec,
} from "../../host/compaction/agent-compact-spec.js";

describe("serveOwlCompactCall", () => {
  const on = parseAgentCompactValue("on");

  it("schedules: stashes and answers the scheduled text", () => {
    const outcome = serveOwlCompactCall(
      { continue_notes: "wrap up the refactor" },
      { setting: on, contextTokensK: null, key: "k", agentId: null, subagentsCompactHere: true },
    );
    expect(outcome).toEqual({ text: OWL_COMPACT_SCHEDULED_TEXT, error: false });
    expect(peekPendingCompact("k")?.notes).toBe("wrap up the refactor");
    clearPendingCompact("k");
  });

  it("refuses when the setting is off", () => {
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      {
        setting: parseAgentCompactValue("off"),
        contextTokensK: null,
        key: "k",
        agentId: null,
        subagentsCompactHere: true,
      },
    );
    expect(outcome).toEqual({ text: OWL_COMPACT_DISABLED_TEXT, error: true });
    expect(peekPendingCompact("k")).toBeNull();
  });

  it("refuses under the floor with the measured context", () => {
    const setting = parseAgentCompactValue("on>40k");
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting, contextTokensK: 25, key: "k", agentId: null, subagentsCompactHere: true },
    );
    expect(outcome.text).toBe("compaction not scheduled: context at 25k is below the user set 40k threshold");
    expect(outcome.error).toBe(true);
    expect(peekPendingCompact("k")).toBeNull();
  });

  it("a subagent's notes are kept for its automatic compaction (the latest call wins), and it is told so", () => {
    const deps = { setting: on, contextTokensK: null, key: "k|ag-1", agentId: "ag-1", subagentsCompactHere: true };
    expect(serveOwlCompactCall({ continue_notes: "first" }, deps)).toEqual({
      text: OWL_COMPACT_NOTES_KEPT_TEXT,
      error: false,
    });
    serveOwlCompactCall({ continue_notes: "second" }, deps);
    expect(OWL_COMPACT_NOTES_KEPT_TEXT).toBe(
      "notes kept: your context compacts automatically when it fills up, and the summary will carry them — continue your work; call again to replace them",
    );
    expect(peekPendingCompact("k|ag-1")).toMatchObject({ notes: "second", deferred: true });
    clearPendingCompact("k|ag-1");
  });

  it("a subagent whose compaction owl does not render is refused, and nothing is stashed", () => {
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting: on, contextTokensK: null, key: "k|ag-1", agentId: "ag-1", subagentsCompactHere: false },
    );
    expect(outcome).toEqual({ text: OWL_COMPACT_SUBAGENT_TEXT, error: true });
    expect(OWL_COMPACT_SUBAGENT_TEXT).toBe(
      "compaction not scheduled: subagent compaction can't be triggered by a plugin yet — continue your work",
    );
    expect(peekPendingCompact("k|ag-1")).toBeNull();
  });

  it("an unknown context never blocks the schedule", () => {
    const setting = parseAgentCompactValue("on>40k");
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting, contextTokensK: null, key: "k", agentId: null, subagentsCompactHere: true },
    );
    expect(outcome.error).toBe(false);
    clearPendingCompact("k");
  });
});

describe("firePendingAgentCompact", () => {
  const on = parseAgentCompactValue("on");

  function makeDeps(
    belowFloor = false,
    opts?: Partial<Pick<AgentCompactFireDeps, "turnStartedSince" | "userTurnStartedSince">>,
  ) {
    return {
      sessionCompact: vi.fn(async () => ({})),
      promptSubmit: vi.fn(async () => undefined),
      clockAfter: vi.fn((_ms: number, cb: () => void) => cb()),
      log: vi.fn(),
      belowFloor: () => belowFloor,
      turnStartedSince: opts?.turnStartedSince ?? (() => false),
      userTurnStartedSince: opts?.userTurnStartedSince ?? (() => false),
    };
  }

  it("is a no-op without a pending request", () => {
    const deps = makeDeps();
    firePendingAgentCompact("fk", on, deps);
    expect(deps.sessionCompact).not.toHaveBeenCalled();
  });

  it("defers the compact call on the timer lane and passes the notes as instructions, then submits the continuation", async () => {
    peekSet("fk", "the plan");
    const deps = makeDeps();
    firePendingAgentCompact("fk", on, deps);
    expect(deps.clockAfter).toHaveBeenCalled();
    await vi.waitFor(() => expect(deps.promptSubmit).toHaveBeenCalled());
    expect(deps.sessionCompact).toHaveBeenCalledWith({ instructions: "the plan" });
    expect(deps.promptSubmit).toHaveBeenCalledWith({ text: OWL_COMPACT_CONTINUE_PROMPT });
    clearPendingCompact("fk");
  });

  it("a skipped compact sends NO continuation and clears the stash", async () => {
    peekSet("fk2", "the plan");
    const deps = makeDeps();
    deps.sessionCompact = vi.fn(async () => ({ skip: "session-owl: nothing to compact" }));
    firePendingAgentCompact("fk2", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk2")).toBeNull();
  });

  it("a rejected compact (user abort, provider failure) sends NO continuation and clears the stash", async () => {
    peekSet("fk3", "the plan");
    const deps = makeDeps();
    deps.sessionCompact = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    firePendingAgentCompact("fk3", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk3")).toBeNull();
  });

  it.each([
    "session-owl: $.session.compact: a turn is in flight; the conversation compacts between turns",
    "a turn runs",
    "session-owl: $.session.compact: a turn is running (6fd8aed3-309b-43e7-80d5-4ef14682c580); the conversation compacts between turns, so call it from turn.complete or later",
    "an external turn is driving the conversation; it compacts between turns",
    "a newer turn began before the compaction could be applied",
  ])("a compact refused because a turn took the boundary (%s) keeps the request for the next boundary", async (msg) => {
    peekSet("fk9", "the plan");
    const deps = makeDeps();
    deps.sessionCompact = vi.fn(async () => {
      throw new Error(msg);
    });
    expect(firePendingAgentCompact("fk9", on, deps)).toBe(true);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.log.mock.calls[0]?.[0]).toMatch(/deferred to the next turn boundary/);
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk9")?.notes).toBe("the plan");
    // the next boundary fires the same request, and this time it stands
    const next = makeDeps();
    expect(firePendingAgentCompact("fk9", on, next)).toBe(true);
    await vi.waitFor(() => expect(next.promptSubmit).toHaveBeenCalledTimes(1));
    expect(next.sessionCompact).toHaveBeenCalledWith({ instructions: "the plan" });
    clearPendingCompact("fk9");
  });

  it("a rejection after a main turn started past the boundary keeps the request (whatever the message)", async () => {
    peekSet("fk10", "the plan");
    const deps = makeDeps(false, { turnStartedSince: () => true });
    deps.sessionCompact = vi.fn(async () => {
      throw new Error("busy");
    });
    firePendingAgentCompact("fk10", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk10")?.notes).toBe("the plan");
    clearPendingCompact("fk10");
  });

  it("a refusal that arrives after the compaction took the notes puts the request back", async () => {
    peekSet("fk11", "the plan");
    const deps = makeDeps();
    deps.sessionCompact = vi.fn(async () => {
      consumePendingCompact("fk11"); // the takeover rendered them, then a newer turn won
      throw new Error("a newer turn began before the compaction could be applied");
    });
    firePendingAgentCompact("fk11", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(peekPendingCompact("fk11")).toMatchObject({ notes: "the plan", deferred: true });
    clearPendingCompact("fk11");
  });

  it("a fire-time floor hit sends nothing and clears the stash", async () => {
    peekSet("fk6", "the plan");
    const deps = makeDeps(true);
    firePendingAgentCompact("fk6", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.sessionCompact).not.toHaveBeenCalled();
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk6")).toBeNull();
  });

  it("a user steer that started a turn after the compaction owns the continuation (nothing submits)", async () => {
    peekSet("fk7", "the plan");
    const deps = makeDeps(false, { userTurnStartedSince: () => true });
    firePendingAgentCompact("fk7", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
  });

  it("a compaction that stood continues exactly once", async () => {
    peekSet("fk5", "the plan");
    const deps = makeDeps();
    deps.sessionCompact = vi.fn(async () => ({ messages: [] }));
    firePendingAgentCompact("fk5", on, deps);
    await vi.waitFor(() => expect(deps.promptSubmit).toHaveBeenCalledTimes(1));
  });

  it("drops the request when the setting flipped off after the call", () => {
    peekSet("fk4", "the plan");
    const deps = makeDeps();
    expect(firePendingAgentCompact("fk4", parseAgentCompactValue("off"), deps)).toBe(false);
    expect(deps.sessionCompact).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk4")).toBeNull();
  });

  it("says whether this boundary scheduled a compaction (the boundary's own stages stand aside for it)", async () => {
    expect(firePendingAgentCompact("fk8", on, makeDeps())).toBe(false); // nothing pending
    peekSet("fk8", "the plan");
    const parked: Array<() => void> = [];
    const deps = { ...makeDeps(), clockAfter: vi.fn((_ms: number, cb: () => void) => parked.push(cb)) };
    expect(firePendingAgentCompact("fk8", on, deps)).toBe(true); // scheduled
    expect(firePendingAgentCompact("fk8", on, deps)).toBe(false); // already firing — no second fire
    for (const cb of parked.splice(0)) cb();
    await vi.waitFor(() => expect(deps.sessionCompact).toHaveBeenCalledTimes(1));
    for (const cb of parked.splice(0)) cb(); // the continuation's deferral
    clearPendingCompact("fk8");
  });
});

describe("a queued delivery's turn yields to the pending compaction", () => {
  const on = parseAgentCompactValue("on");

  function yieldDeps(over: Partial<Parameters<typeof yieldTurnToPendingCompact>[3]> = {}) {
    return {
      turnAbort: vi.fn(async () => undefined),
      clockAfter: vi.fn((_ms: number, cb: () => void) => setTimeout(cb, 0)),
      log: vi.fn(),
      belowFloor: () => false,
      ...over,
    };
  }

  function fireDeps(over: Partial<AgentCompactFireDeps> = {}) {
    return {
      sessionCompact: vi.fn(async (): Promise<{ skip?: string }> => ({})),
      promptSubmit: vi.fn(async () => undefined),
      clockAfter: vi.fn((_ms: number, cb: () => void) => cb()),
      log: vi.fn(),
      belowFloor: () => false,
      turnStartedSince: () => false,
      userTurnStartedSince: () => false,
      ...over,
    };
  }

  it("cancels the turn, and its completion is recognized once", async () => {
    setPendingCompact("yk1", "the plan");
    const deps = yieldDeps();
    expect(await yieldTurnToPendingCompact("yk1", "t-2", on, deps)).toBe(true);
    expect(deps.turnAbort).toHaveBeenCalledWith({ turnId: "t-2" });
    expect(peekPendingCompact("yk1")?.notes).toBe("the plan");
    expect(takeYieldedTurn("yk1", "t-other")).toBe(false);
    expect(takeYieldedTurn("yk1", "t-2")).toBe(true);
    expect(takeYieldedTurn("yk1", "t-2")).toBe(false);
    clearAgentCompactFiringForSession("yk1");
    clearPendingCompact("yk1");
  });

  it("leaves the turn alone without a request, with the setting off, or below the floor", async () => {
    const deps = yieldDeps();
    expect(await yieldTurnToPendingCompact("yk2", "t-2", on, deps)).toBe(false);
    setPendingCompact("yk2", "the plan");
    expect(await yieldTurnToPendingCompact("yk2", "t-2", parseAgentCompactValue("off"), deps)).toBe(false);
    expect(await yieldTurnToPendingCompact("yk2", "t-2", on, yieldDeps({ ...deps, belowFloor: () => true }))).toBe(
      false,
    );
    expect(deps.turnAbort).not.toHaveBeenCalled();
    clearPendingCompact("yk2");
  });

  it("waits for the boundary's own fire: a refusal that drops the request leaves nothing to yield to", async () => {
    setPendingCompact("yk3", "the plan");
    let refuse: (err: Error) => void = () => {};
    const fire = fireDeps({
      sessionCompact: vi.fn(
        () =>
          new Promise<{ skip?: string }>((_resolve, reject) => {
            refuse = reject;
          }),
      ),
    });
    firePendingAgentCompact("yk3", on, fire);
    const deps = yieldDeps({ clockAfter: vi.fn() });
    const yielding = yieldTurnToPendingCompact("yk3", "t-2", on, deps);
    refuse(new Error("not available in a headless (-p / SDK) session yet"));
    expect(await yielding).toBe(false);
    expect(deps.turnAbort).not.toHaveBeenCalled();
  });

  it("leaves the turn alone while the compaction itself runs", async () => {
    setPendingCompact("yk4", "the plan");
    firePendingAgentCompact("yk4", on, fireDeps({ sessionCompact: vi.fn(() => new Promise<never>(() => {})) }));
    const deps = yieldDeps();
    expect(await yieldTurnToPendingCompact("yk4", "t-2", on, deps)).toBe(false);
    expect(deps.turnAbort).not.toHaveBeenCalled();
    clearAgentCompactFiringForSession("yk4");
    clearPendingCompact("yk4");
  });

  it("a refused cancel keeps the request for the turn's own boundary", async () => {
    setPendingCompact("yk5", "the plan");
    const deps = yieldDeps({
      turnAbort: vi.fn(async () => {
        throw new Error("t-2 is not the running turn");
      }),
    });
    expect(await yieldTurnToPendingCompact("yk5", "t-2", on, deps)).toBe(false);
    expect(takeYieldedTurn("yk5", "t-2")).toBe(false);
    expect(peekPendingCompact("yk5")?.notes).toBe("the plan");
    clearPendingCompact("yk5");
  });

  it.each([
    ["a veto", async () => ({ skip: "session-owl: nothing to compact (session too small)" })],
    [
      "a provider failure",
      async () => {
        throw new Error("provider unavailable");
      },
    ],
  ])("%s after a yielded turn still continues: the delivery is unanswered", async (_name, sessionCompact) => {
    setPendingCompact("yk6", "the plan");
    await yieldTurnToPendingCompact("yk6", "t-2", on, yieldDeps());
    takeYieldedTurn("yk6", "t-2");
    const deps = fireDeps({ sessionCompact });
    firePendingAgentCompact("yk6", on, deps);
    await vi.waitFor(() => expect(deps.promptSubmit).toHaveBeenCalledWith({ text: OWL_COMPACT_CONTINUE_PROMPT }));
    expect(peekPendingCompact("yk6")).toBeNull();
  });

  it("the person's own cancel of the compaction continues nothing, yielded turn or not", async () => {
    setPendingCompact("yk7", "the plan");
    await yieldTurnToPendingCompact("yk7", "t-2", on, yieldDeps());
    takeYieldedTurn("yk7", "t-2");
    const deps = fireDeps({
      sessionCompact: vi.fn(async () => ({ skip: "session-owl compaction canceled: compaction aborted" })),
    });
    firePendingAgentCompact("yk7", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("yk7")).toBeNull();
  });
});

describe("the registration spec drift pin", () => {
  it("the description matches the vendored core text (the spec literals never drift)", () => {
    expect(OWL_COMPACT_TOOL_DESCRIPTION).toBe(CORE_OWL_COMPACT_DESCRIPTION);
  });

  it("the schema carries the required unbounded string parameter", () => {
    expect(OWL_COMPACT_INPUT_SCHEMA).toEqual({
      type: "object",
      properties: {
        continue_notes: {
          type: "string",
          description: CORE_OWL_COMPACT_NOTES_DESCRIPTION,
          minLength: 1,
        },
      },
      required: ["continue_notes"],
    });
  });

  it("the full name is engine-namespaced", () => {
    expect(OWL_COMPACT_FULL_NAME).toBe("mcp__session-owl__owl_compact");
  });

  it("the boot spec is in the prompt's list; the mid-session spec is deferred", () => {
    expect(owlCompactToolSpec().isDeferred).toBe(false);
    expect(owlCompactDeferredToolSpec().isDeferred).toBe(true);
    expect(owlCompactDeferredToolSpec().name).toBe(owlCompactToolSpec().name);
  });
});

function peekSet(key: string, notes: string): void {
  setPendingCompact(key, notes);
}
