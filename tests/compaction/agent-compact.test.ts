// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The pi owl_compact tool: the validation paths (off refusal, the context
// floor, the scheduled stash) and the settled-boundary fire (notes through
// customInstructions, the followUp on both outcomes, the stash cleanup).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  firePendingCompactAtSettled,
  makeOwlCompactTool,
  remindCompactAtTurnEnd,
} from "../../src/compaction/agent-compact.js";
import {
  clearPendingCompact,
  compactNotesFor,
  OWL_COMPACT_CONTINUE_PROMPT,
  OWL_COMPACT_DISABLED_TEXT,
  OWL_COMPACT_KEY,
  OWL_COMPACT_SCHEDULED_TEXT,
  peekPendingCompact,
  setPendingCompact,
} from "../../src/compaction/agent-compact-core.js";
import { rearmCompactReminder } from "../../src/compaction/compact-reminder.js";
import { _resetGetSessionOwlSettings, _setGetSessionOwlSettings, DEFAULT_CONFIG } from "../../src/config/schema.js";

let owlEnabled = true;

function setAgentCompact(value: string): void {
  _setGetSessionOwlSettings(() => ({ ...DEFAULT_CONFIG, agentCompact: value, enabled: owlEnabled }));
}

function setEnabled(value: boolean): void {
  owlEnabled = value;
}

/** Run the tool's execute with the engine-side arguments filled in. */
async function runTool(
  tool: ReturnType<typeof makeOwlCompactTool>,
  params: { continue_notes: string },
  ctx: unknown,
): Promise<{ content: { type: string; text?: string }[] }> {
  type Execute = ReturnType<typeof makeOwlCompactTool>["execute"];
  type Ctx = Parameters<Execute>[4];
  const outcome = await tool.execute("t", params, undefined, undefined, ctx as Ctx);
  return outcome as { content: { type: string; text?: string }[] };
}

function firstText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.find((b) => b.type === "text")?.text ?? "";
}

describe("the owl_compact tool execute", () => {
  beforeEach(() => {
    clearPendingCompact(OWL_COMPACT_KEY);
    _resetGetSessionOwlSettings();
    owlEnabled = true;
  });

  it("schedules: stashes the notes and answers the scheduled text", async () => {
    setAgentCompact("on");
    const tool = makeOwlCompactTool();
    const result = await runTool(tool, { continue_notes: "finish the parser, then run the battery" }, {});
    expect(firstText(result)).toBe(OWL_COMPACT_SCHEDULED_TEXT);
    expect(peekPendingCompact(OWL_COMPACT_KEY)?.notes).toBe("finish the parser, then run the battery");
  });

  it("refuses when the setting is off mid-session", async () => {
    setAgentCompact("off");
    const tool = makeOwlCompactTool();
    const result = await runTool(tool, { continue_notes: "x" }, {});
    expect(firstText(result)).toBe(OWL_COMPACT_DISABLED_TEXT);
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
  });

  it("refuses under the floor with the measured context", async () => {
    setAgentCompact("on>40k");
    const ctx = {
      getContextUsage: async () => ({ tokens: 25_000, contextWindow: 200_000, percent: 12.5 }),
    };
    const tool = makeOwlCompactTool();
    const result = await runTool(tool, { continue_notes: "x" }, ctx);
    expect(firstText(result)).toBe("compaction not scheduled: context at 25k is below the user set 40k threshold");
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
  });

  it("refuses when owl is disabled (a dormant owl is compaction-transparent)", async () => {
    setAgentCompact("on");
    setEnabled(false);
    const tool = makeOwlCompactTool();
    const result = await runTool(tool, { continue_notes: "x" }, {});
    expect(firstText(result)).toBe(OWL_COMPACT_DISABLED_TEXT);
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
  });

  it("schedules above the floor", async () => {
    setAgentCompact("on>40k");
    const ctx = { getContextUsage: async () => ({ tokens: 60_000, contextWindow: 200_000, percent: 30 }) };
    const tool = makeOwlCompactTool();
    const result = await runTool(tool, { continue_notes: "x" }, ctx);
    expect(firstText(result)).toBe(OWL_COMPACT_SCHEDULED_TEXT);
  });
});

describe("firePendingCompactAtSettled", () => {
  beforeEach(() => {
    clearPendingCompact(OWL_COMPACT_KEY);
    _resetGetSessionOwlSettings();
    owlEnabled = true;
  });

  afterEach(() => {
    _resetGetSessionOwlSettings();
  });

  function makeCtx(
    overrides: {
      isIdle?: () => boolean;
      hasPendingMessages?: () => boolean;
      branch?: unknown[];
    } | null,
  ) {
    return {
      compact: vi.fn(),
      isIdle: overrides?.isIdle ?? (() => true),
      hasPendingMessages: overrides?.hasPendingMessages ?? (() => false),
      sessionManager: { getBranch: () => overrides?.branch ?? [] },
    };
  }

  function assistantEntry(stopReason: string) {
    return { type: "message", message: { role: "assistant", stopReason } };
  }

  function makePi() {
    return { sendMessage: vi.fn() };
  }

  it("is a no-op without a pending request", () => {
    setAgentCompact("on");
    const ctx = makeCtx(null);
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], makePi(), false);
    expect(ctx.compact).not.toHaveBeenCalled();
  });

  it("passes the notes as customInstructions", () => {
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx(null);
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    expect(ctx.compact).toHaveBeenCalledWith(expect.objectContaining({ customInstructions: "the plan" }));
  });

  it("the fired instructions reach the hook as the agent's notes — rendered once, never as the user's", () => {
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx(null);
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], makePi(), false);
    const options = ctx.compact.mock.calls[0]?.[0] as { customInstructions: string };
    // the compaction hook resolves its notes from the event's customInstructions
    expect(compactNotesFor(OWL_COMPACT_KEY, options.customInstructions)).toEqual([
      { text: "the plan", origin: "agent" },
    ]);
  });

  it("onComplete sends the continuation followUp as the extension's own message", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx(null);
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    const options = ctx.compact.mock.calls[0]?.[0] as { onComplete: () => void };
    options.onComplete();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: "session-owl", content: OWL_COMPACT_CONTINUE_PROMPT, display: true },
      { deliverAs: "followUp", triggerTurn: true },
    );
    vi.useRealTimers();
  });

  it.each(["json", "print"])(
    "%s mode holds the settlement until the compaction ends, and continues at once",
    async (mode) => {
      setAgentCompact("on");
      peekSet("the plan");
      const ctx = { ...makeCtx(null), mode };
      const pi = makePi();
      let settled = false;
      const firing = firePendingCompactAtSettled(
        ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0],
        pi,
        false,
      ).then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(ctx.compact).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      const options = ctx.compact.mock.calls[0]?.[0] as { onComplete: () => void };
      options.onComplete();
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
      await firing;
    },
  );

  it("json mode lets the run end when the compaction failed", async () => {
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = { ...makeCtx(null), mode: "json" };
    const pi = makePi();
    const firing = firePendingCompactAtSettled(
      ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0],
      pi,
      false,
    );
    await Promise.resolve();
    const options = ctx.compact.mock.calls[0]?.[0] as { onError: (err: Error) => void };
    options.onError(new Error("nothing to compact"));
    await firing;
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
  });

  it.each(["tui", "rpc"])("%s mode settles at once: the process stays for the compaction", async (mode) => {
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = { ...makeCtx(null), mode };
    await firePendingCompactAtSettled(
      ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0],
      makePi(),
      false,
    );
    expect(ctx.compact).toHaveBeenCalledTimes(1);
  });

  it("onError clears the stash and sends NO continuation (a failed compact stays failed)", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx(null);
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    // the compaction hook never ran (nothing to compact): the stash survives
    // the compact call itself — the error callback must drop it
    const options = ctx.compact.mock.calls[0]?.[0] as { onError: (err: Error) => void };
    options.onError(new Error("Nothing to compact"));
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a sync rejection clears the stash and sends NO continuation", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = {
      compact: vi.fn(() => {
        throw new Error("busy");
      }),
    };
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a user steer that started a run owns the continuation (the follow-up never sends)", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx({ isIdle: () => false }); // the steer's run is streaming
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    const options = ctx.compact.mock.calls[0]?.[0] as { onComplete: () => void };
    options.onComplete();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a queued steer waiting to deliver owns the continuation too", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx({ hasPendingMessages: () => true });
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    const options = ctx.compact.mock.calls[0]?.[0] as { onComplete: () => void };
    options.onComplete();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a run the user aborted drops the request whole — no compaction, no continuation", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx(null);
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, true);
    expect(ctx.compact).not.toHaveBeenCalled();
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a run an error ended drops the request whole — no compaction, no continuation", () => {
    vi.useFakeTimers();
    setAgentCompact("on");
    peekSet("the plan");
    const branch = [
      assistantEntry("toolUse"),
      { type: "message", message: { role: "toolResult" } },
      assistantEntry("error"),
    ];
    const ctx = makeCtx({ branch });
    const pi = makePi();
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], pi, false);
    expect(ctx.compact).not.toHaveBeenCalled();
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
    vi.advanceTimersByTime(600);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a run that answered fires (an earlier error the retry recovered from never counts)", () => {
    setAgentCompact("on");
    peekSet("the plan");
    const ctx = makeCtx({ branch: [assistantEntry("error"), assistantEntry("toolUse"), assistantEntry("stop")] });
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], makePi(), false);
    expect(ctx.compact).toHaveBeenCalledWith(expect.objectContaining({ customInstructions: "the plan" }));
  });

  it("drops the request when the setting flipped off after the call", () => {
    setAgentCompact("off");
    peekSet("the plan");
    const ctx = makeCtx(null);
    firePendingCompactAtSettled(ctx as unknown as Parameters<typeof firePendingCompactAtSettled>[0], makePi(), false);
    expect(ctx.compact).not.toHaveBeenCalled();
    expect(peekPendingCompact(OWL_COMPACT_KEY)).toBeNull();
  });
});

function peekSet(notes: string): void {
  setPendingCompact(OWL_COMPACT_KEY, notes);
}

describe("remindCompactAtTurnEnd", () => {
  type Ctx = Parameters<typeof remindCompactAtTurnEnd>[0];
  const TEXT =
    "The context holds 650K of 1M tokens. Please schedule a compaction with owl_compact at a moment that suits your work.";

  const WITH_TOOL = ["bash", "owl_compact"];
  const makePi = (tools: string[]) => ({ sendMessage: vi.fn(), getActiveTools: () => tools });

  function ctxAt(tokens: number | null): Ctx {
    return { getContextUsage: () => ({ tokens, contextWindow: 1_000_000, percent: null }) } as unknown as Ctx;
  }

  beforeEach(() => {
    clearPendingCompact(OWL_COMPACT_KEY);
    rearmCompactReminder(OWL_COMPACT_KEY);
    _setGetSessionOwlSettings(() => ({ ...DEFAULT_CONFIG, compactReminder: "600K" }));
  });

  afterEach(() => {
    rearmCompactReminder(OWL_COMPACT_KEY);
    _resetGetSessionOwlSettings();
    vi.unstubAllEnvs();
  });

  it("steers the running agent once, in the extension's own name", () => {
    const pi = makePi(WITH_TOOL);
    remindCompactAtTurnEnd(ctxAt(500_000), pi, true);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    remindCompactAtTurnEnd(ctxAt(650_000), pi, true);
    remindCompactAtTurnEnd(ctxAt(700_000), pi, true);
    expect(pi.sendMessage.mock.calls).toEqual([
      [
        { customType: "session-owl", content: TEXT, display: true },
        { deliverAs: "steer", triggerTurn: true },
      ],
    ]);
  });

  it("after a run's last step it waits for the next prompt instead of starting a turn", () => {
    const pi = makePi(WITH_TOOL);
    remindCompactAtTurnEnd(ctxAt(650_000), pi, false);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: "session-owl", content: TEXT, display: true },
      { deliverAs: "nextTurn", triggerTurn: false },
    );
  });

  it("a subagent's own session is reminded like any other", () => {
    vi.stubEnv("PI_SUBAGENT_PARENT_PID", "1");
    const pi = makePi(WITH_TOOL);
    remindCompactAtTurnEnd(ctxAt(650_000), pi, true);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("an unknown fill, or an agent without the tool, is never reminded", () => {
    const pi = makePi(WITH_TOOL);
    remindCompactAtTurnEnd(ctxAt(null), pi, true);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    const without = makePi(["bash"]);
    remindCompactAtTurnEnd(ctxAt(650_000), without, true);
    expect(without.sendMessage).not.toHaveBeenCalled();
  });

  it("a failed delivery is tried again at the next step", () => {
    const failing = makePi(WITH_TOOL);
    failing.sendMessage.mockImplementation(() => {
      throw new Error("stale context");
    });
    remindCompactAtTurnEnd(ctxAt(650_000), failing, true);
    const pi = makePi(WITH_TOOL);
    remindCompactAtTurnEnd(ctxAt(650_000), pi, true);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  });
});
