// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The pi host of agent-initiated compaction: the owl_compact ToolDefinition
// and the turn-boundary fire. The unified flow (both platforms): the tool
// call validates + stashes the notes; the run settles; the fire helper calls
// ctx.compact with the notes as customInstructions; the compaction hook (see
// hook.ts) consumes the stash and renders it into the summary; the followUp
// resumes the agent automatically.

import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSessionOwlSettings } from "../config/schema.js";
import { isConflictPaused } from "../conflicts/pause.js";
import { log } from "../log.js";
import {
  clearPendingCompact,
  OWL_COMPACT_CONTINUE_PROMPT,
  OWL_COMPACT_DESCRIPTION,
  OWL_COMPACT_DISABLED_TEXT,
  OWL_COMPACT_KEY,
  OWL_COMPACT_NOTES_DESCRIPTION,
  OWL_COMPACT_NOTES_PARAM,
  OWL_COMPACT_SCHEDULED_TEXT,
  OWL_COMPACT_TOOL,
  OWL_PAUSED_REASON,
  owlCompactBelowFloorText,
  parseAgentCompactValue,
  peekPendingCompact,
  setPendingCompact,
} from "./agent-compact-core.js";
import { compactReminderText, rearmCompactReminder, takeCompactReminder } from "./compact-reminder.js";

/** The owl_compact parameters: one required, unbounded string. */
const OWL_COMPACT_PARAMS = Type.Object({
  [OWL_COMPACT_NOTES_PARAM]: Type.String({ description: OWL_COMPACT_NOTES_DESCRIPTION, minLength: 1 }),
});

/** How long the post-compaction follow-up waits before injecting, so a user
 *  steer typed during compaction is delivered first (the same race the todo
 *  extension's deferred inject solves). */
const FOLLOWUP_DEFER_MS = 600;

/** Text tool result helper. */
function textResult(text: string, error: boolean) {
  return {
    content: [{ type: "text" as const, text }],
    details: error ? { error: true } : { ok: true },
  };
}

/** Context tokens rounded to thousands, or null when unknown. */
async function contextTokensK(ctx: ExtensionContext): Promise<number | null> {
  if (typeof ctx.getContextUsage !== "function") return null;
  try {
    const usage = await ctx.getContextUsage();
    const tokens = usage?.tokens;
    return typeof tokens === "number" && tokens > 0 ? Math.round(tokens / 1000) : null;
  } catch (err) {
    log.warn(
      `context usage read failed (the floor check proceeds without it): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Build the owl_compact ToolDefinition. The execute validates against the
 *  live setting, stashes the notes, and answers; nothing here compacts —
 *  the fire waits for the run to settle. */
export function makeOwlCompactTool(): ToolDefinition<typeof OWL_COMPACT_PARAMS> {
  return {
    name: OWL_COMPACT_TOOL,
    label: "Compact now",
    description: OWL_COMPACT_DESCRIPTION,
    parameters: OWL_COMPACT_PARAMS,
    async execute(
      _toolCallId: string,
      params: { continue_notes?: string },
      _signal: unknown,
      _onUpdate: unknown,
      ctx: ExtensionContext,
    ) {
      const settings = getSessionOwlSettings();
      // a dormant owl (disabled or conflict-paused) is compaction-transparent:
      // a fired request would run the engine's native compaction — refuse
      if (isConflictPaused()) {
        return textResult(OWL_PAUSED_REASON, true);
      }
      if (!settings.enabled) {
        return textResult(OWL_COMPACT_DISABLED_TEXT, true);
      }
      const setting = parseAgentCompactValue(settings.agentCompact);
      if (setting.mode === "off") {
        return textResult(OWL_COMPACT_DISABLED_TEXT, true);
      }
      if (setting.thresholdK !== null) {
        const tokensK = await contextTokensK(ctx);
        if (tokensK !== null && tokensK < setting.thresholdK) {
          return textResult(owlCompactBelowFloorText(tokensK, setting.thresholdK), true);
        }
      }
      const notes = typeof params[OWL_COMPACT_NOTES_PARAM] === "string" ? params[OWL_COMPACT_NOTES_PARAM] : "";
      setPendingCompact(OWL_COMPACT_KEY, notes);
      return textResult(OWL_COMPACT_SCHEDULED_TEXT, false);
    },
  };
}

/** The custom type of the message the extension sends on its own account. */
const OWN_MESSAGE_TYPE = "session-owl";
const SHOWN = true;
const STARTS_A_TURN = true;

/** The message-sending slice of pi's ExtensionAPI the fire needs. */
export interface FollowUpSender {
  sendMessage: (
    message: { customType: string; content: string; display: boolean },
    options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean },
  ) => unknown;
}

/** The slice the reminder needs: sending, and the tools this agent has. */
export interface ReminderSender extends FollowUpSender {
  getActiveTools: () => string[];
}

/** The deferred follow-up: resume text delivered as the extension's own
 *  message — the session shows and stores it under the extension's name, the
 *  model reads it the way it reads a user message — queued so
 *  anything the user typed during compaction goes first. When the user's
 *  own message already owns the continuation (a steer delivered after the
 *  compaction started a run, or one queued waiting), the follow-up is
 *  redundant and never sends. */
function sendFollowUp(pi: FollowUpSender, text: string, ctx: ExtensionContext): void {
  setTimeout(() => {
    try {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        log.info("continuation follow-up skipped: the user's own message owns the continuation");
        return;
      }
    } catch (err) {
      log.error(`continuation follow-up failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    submitFollowUp(pi, text);
  }, FOLLOWUP_DEFER_MS);
}

/** Send the follow-up now. */
function submitFollowUp(pi: FollowUpSender, text: string): void {
  try {
    pi.sendMessage(
      { customType: OWN_MESSAGE_TYPE, content: text, display: SHOWN },
      { deliverAs: "followUp", triggerTurn: STARTS_A_TURN },
    );
  } catch (err) {
    log.error(`continuation follow-up failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** After a model step: when the context reached the compactReminder setting,
 *  ask the agent once to schedule a compaction, as the extension's own
 *  message (the way the continuation goes out). A step that called tools gets
 *  it as a steer, before the next model request; after a run's last step it
 *  waits for the next prompt instead of starting a turn nobody asked for. An
 *  agent that does not have the owl_compact tool is never asked. */
export function remindCompactAtTurnEnd(ctx: ExtensionContext, pi: ReminderSender, calledTools: boolean): void {
  if (typeof ctx.getContextUsage !== "function" || !pi.getActiveTools().includes(OWL_COMPACT_TOOL)) return;
  const usage = ctx.getContextUsage();
  const reminder = takeCompactReminder(
    OWL_COMPACT_KEY,
    { tokens: usage?.tokens ?? null, window: usage?.contextWindow ?? null },
    getSessionOwlSettings(),
    compactReminderText,
  );
  if (reminder === null) return;
  try {
    pi.sendMessage(
      { customType: OWN_MESSAGE_TYPE, content: reminder, display: SHOWN },
      { deliverAs: calledTools ? "steer" : "nextTurn", triggerTurn: calledTools },
    );
    log.info(`compaction reminder sent: ${reminder}`);
  } catch (err) {
    rearmCompactReminder(OWL_COMPACT_KEY);
    log.warn(`compaction reminder failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Whether the run ended on an error: its last assistant message carries
 *  stopReason "error" (retries exhausted, an unavailable provider). An
 *  unreadable session reads as no error — the stop reason is the only signal
 *  agent_settled lacks. */
function runEndedInError(ctx: ExtensionContext): boolean {
  try {
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type !== "message") continue;
      const message = entry.message as { role?: string; stopReason?: string };
      if (message.role !== "assistant") continue;
      return message.stopReason === "error";
    }
  } catch (err) {
    log.warn(
      `run stop-reason read failed (the fire proceeds without it): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return false;
}

/** The run modes whose process ends with its prompt (a json-mode subagent, a
 *  plain -p run): what is still open when the settlement returns is lost. */
const ONE_PROMPT_MODES: ReadonlySet<string> = new Set(["json", "print"]);

/** Fire the pending agent-initiated compaction at the settled boundary. No
 *  pending request = a no-op (the plain agent_settled of every run). A run
 *  the user aborted (Escape) or one an error ended drops the request whole —
 *  no compaction, no continuation: the user decides what comes next. The
 *  notes ride customInstructions into the compaction hook, which consumes
 *  the stash when the compaction runs. The followUp resumes the agent ONLY
 *  when the compaction stood: a user abort (cancel), an unavailable
 *  service/provider, or any other failure ends the flow without a
 *  continuation — the session stays where the failure left it. In a mode
 *  whose process ends with its prompt the settlement waits for the compaction
 *  and hands pi the continuation at once, so the run goes on to its result
 *  instead of exiting mid-compaction. */
export async function firePendingCompactAtSettled(
  ctx: ExtensionContext,
  pi: FollowUpSender,
  aborted: boolean,
): Promise<void> {
  const pending = peekPendingCompact(OWL_COMPACT_KEY);
  if (pending === null) return;
  if (aborted) {
    log.info("agent-initiated compaction dropped: the user aborted the run");
    clearPendingCompact(OWL_COMPACT_KEY);
    return;
  }
  if (runEndedInError(ctx)) {
    log.info("agent-initiated compaction dropped: the run ended on an error");
    clearPendingCompact(OWL_COMPACT_KEY);
    return;
  }
  const settings = getSessionOwlSettings();
  const setting = parseAgentCompactValue(settings.agentCompact);
  if (!settings.enabled || isConflictPaused() || setting.mode === "off") {
    clearPendingCompact(OWL_COMPACT_KEY);
    return;
  }
  try {
    if (setting.thresholdK !== null) {
      const tokensK = await contextTokensK(ctx);
      if (tokensK !== null && tokensK < setting.thresholdK) {
        log.warn("agent-initiated compaction not fired: context below the floor (re-checked at fire time)");
        clearPendingCompact(OWL_COMPACT_KEY);
        return;
      }
    }
    const onePrompt = ONE_PROMPT_MODES.has(ctx.mode);
    const fire = (ended: () => void): void =>
      ctx.compact({
        customInstructions: pending.notes,
        onComplete: () => {
          if (onePrompt) submitFollowUp(pi, OWL_COMPACT_CONTINUE_PROMPT);
          else sendFollowUp(pi, OWL_COMPACT_CONTINUE_PROMPT, ctx);
          ended();
        },
        onError: (err: Error) => {
          log.warn(`agent-initiated compaction failed (no continuation): ${err.message}`);
          // a compact that never reached the compaction hook (nothing to
          // compact, already compacted), a user cancel, or a provider failure:
          // drop the request and continue nothing
          clearPendingCompact(OWL_COMPACT_KEY);
          ended();
        },
      });
    if (onePrompt) await new Promise<void>(fire);
    else fire(() => {});
  } catch (err) {
    log.warn(
      `agent-initiated compaction rejected (no continuation): ${err instanceof Error ? err.message : String(err)}`,
    );
    clearPendingCompact(OWL_COMPACT_KEY);
  }
}
