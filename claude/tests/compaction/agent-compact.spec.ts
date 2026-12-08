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
  OWL_COMPACT_CONTINUE_PROMPT,
  OWL_COMPACT_DISABLED_TEXT,
  OWL_COMPACT_SCHEDULED_TEXT,
  parseAgentCompactValue,
  peekPendingCompact,
  setPendingCompact,
} from "../../core/src/compaction/agent-compact-core.js";
import {
  firePendingAgentCompact,
  OWL_COMPACT_SUBAGENT_TEXT,
  serveOwlCompactCall,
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
      { setting: on, contextTokensK: null, key: "k", agentId: null },
    );
    expect(outcome).toEqual({ text: OWL_COMPACT_SCHEDULED_TEXT, error: false });
    expect(peekPendingCompact("k")?.notes).toBe("wrap up the refactor");
    clearPendingCompact("k");
  });

  it("refuses when the setting is off", () => {
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting: parseAgentCompactValue("off"), contextTokensK: null, key: "k", agentId: null },
    );
    expect(outcome).toEqual({ text: OWL_COMPACT_DISABLED_TEXT, error: true });
    expect(peekPendingCompact("k")).toBeNull();
  });

  it("refuses under the floor with the measured context", () => {
    const setting = parseAgentCompactValue("on>40k");
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting, contextTokensK: 25, key: "k", agentId: null },
    );
    expect(outcome.text).toBe("compaction not scheduled: context at 25k is below the user set 40k threshold");
    expect(outcome.error).toBe(true);
    expect(peekPendingCompact("k")).toBeNull();
  });

  it("refuses a subagent loop (a plugin cannot start a subagent's compaction) and stashes nothing", () => {
    const outcome = serveOwlCompactCall(
      { continue_notes: "x" },
      { setting: on, contextTokensK: null, key: "k|ag-1", agentId: "ag-1" },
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
      { setting, contextTokensK: null, key: "k", agentId: null },
    );
    expect(outcome.error).toBe(false);
    clearPendingCompact("k");
  });
});

describe("firePendingAgentCompact", () => {
  const on = parseAgentCompactValue("on");

  function makeDeps(belowFloor = false, opts?: { userTurnStartedSince?: (ts: number) => boolean }) {
    return {
      sessionCompact: vi.fn(async () => ({})),
      promptSubmit: vi.fn(async () => undefined),
      clockAfter: vi.fn((_ms: number, cb: () => void) => cb()),
      log: vi.fn(),
      belowFloor: () => belowFloor,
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
    const deps = makeDeps(false, { userTurnStartedSince: () => true });
    deps.sessionCompact = vi.fn(async () => {
      throw new Error("busy");
    });
    firePendingAgentCompact("fk10", on, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalled());
    expect(deps.promptSubmit).not.toHaveBeenCalled();
    expect(peekPendingCompact("fk10")?.notes).toBe("the plan");
    clearPendingCompact("fk10");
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
