// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The compaction reminder — the shared core. The agent sees neither how full
// its context is nor when the automatic compaction comes, and that one
// carries no continue notes. When the context reaches the compactReminder
// setting, the agent is asked once to schedule its own; the next compaction
// brings the fill back under the setting and arms the reminder again. Both
// hosts (pi and the Claude port) share this module verbatim.

import { OWL_COMPACT_TOOL, parseAgentCompactValue, peekPendingCompact } from "./agent-compact-core.js";

const THOUSAND = 1000;
const MILLION = 1_000_000;

/** The context's fill as the host measures it. */
export interface ContextFill {
  /** Tokens in the context; null when unknown. */
  tokens: number | null;
  /** The model's context window; null when unknown. */
  window: number | null;
}

/** The settings the reminder reads. */
export interface CompactReminderSettings {
  agentCompact: string;
  compactReminder: string;
}

/** Parse a compactReminder value into tokens: "NK" (e.g. "800K"); "off" and
 *  anything unparseable = null (never remind on garbage). */
export function parseCompactReminder(value: string): number | null {
  const match = /^([1-9]\d*)K$/i.exec(value.trim());
  return match === null ? null : Number.parseInt(match[1] as string, 10) * THOUSAND;
}

/** A token figure as the reminder reads it: 812K, 1M, 1.05M. */
function figure(tokens: number): string {
  if (tokens >= MILLION) return `${Number((tokens / MILLION).toFixed(2))}M`;
  return `${Math.round(tokens / THOUSAND)}K`;
}

/** The reminder the agent reads. */
export function compactReminderText(tokens: number, window: number | null): string {
  const held = window === null ? figure(tokens) : `${figure(tokens)} of ${figure(window)}`;
  return `The context holds ${held} tokens. Please schedule a compaction with ${OWL_COMPACT_TOOL} at a moment that suits your work.`;
}

/** The conversations already reminded since their context last sat below the
 *  setting. */
const reminded = new Set<string>();

/** The reminder due for a conversation now, or null. Taking it spends it:
 *  the next one comes only after the fill went below the setting again.
 *  Nothing is due while the agent cannot act on it (agentCompact off, or its
 *  own floor not reached) or has already scheduled a compaction. */
export function takeCompactReminder(key: string, fill: ContextFill, settings: CompactReminderSettings): string | null {
  const agent = parseAgentCompactValue(settings.agentCompact);
  const remindAt = parseCompactReminder(settings.compactReminder);
  if (fill.tokens === null || remindAt === null || agent.mode === "off") return null;
  if (fill.tokens < Math.max(remindAt, (agent.thresholdK ?? 0) * THOUSAND)) {
    reminded.delete(key);
    return null;
  }
  if (reminded.has(key) || peekPendingCompact(key) !== null) return null;
  reminded.add(key);
  return compactReminderText(fill.tokens, fill.window);
}

/** Arm a conversation's reminder again (its delivery failed, its session
 *  ended). */
export function rearmCompactReminder(key: string): void {
  reminded.delete(key);
}
