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

/** Where the reminder is due: at a context size, or that many tokens before
 *  the model's context window is full. */
export interface CompactReminderPoint {
  tokens: number;
  beforeFull: boolean;
}

/** Parse a compactReminder value: "NK" (e.g. "800K") or "-NK" (N thousand
 *  before the window is full); "off" and anything unparseable = null (never
 *  remind on garbage). */
export function parseCompactReminder(value: string): CompactReminderPoint | null {
  const match = /^(-?)([1-9]\d*)K$/i.exec(value.trim());
  if (match === null) return null;
  return { tokens: Number.parseInt(match[2] as string, 10) * THOUSAND, beforeFull: match[1] === "-" };
}

/** The fill a reminder point names on a given window; null when it names none
 *  (the window is unknown, or no larger than the distance asked for). */
function reminderFill(point: CompactReminderPoint, window: number | null): number | null {
  if (!point.beforeFull) return point.tokens;
  return window !== null && window > point.tokens ? window - point.tokens : null;
}

/** A token figure as the reminder reads it: 812K, 1M, 1.05M. */
function figure(tokens: number): string {
  if (tokens >= MILLION) return `${Number((tokens / MILLION).toFixed(2))}M`;
  return `${Math.round(tokens / THOUSAND)}K`;
}

/** The fill as the reminder states it. */
function heldTokens(tokens: number, window: number | null): string {
  return `${window === null ? figure(tokens) : `${figure(tokens)} of ${figure(window)}`} tokens`;
}

/** The reminder the agent reads where it can schedule its own compaction. */
export function compactReminderText(tokens: number, window: number | null): string {
  return `The context holds ${heldTokens(tokens, window)}. Please schedule a compaction with ${OWL_COMPACT_TOOL} at a moment that suits your work.`;
}

/** The reminder where only the automatic compaction can run: it asks for the
 *  notes and promises no compaction at the end of the turn. */
export function compactNotesReminderText(tokens: number, window: number | null): string {
  return `The context holds ${heldTokens(tokens, window)} and compacts automatically when it fills up. Please leave your continue notes with ${OWL_COMPACT_TOOL} at a moment that suits your work.`;
}

/** The conversations already reminded since their context last sat below the
 *  setting. */
const reminded = new Set<string>();

/** The reminder due for a conversation now, or null. Taking it spends it:
 *  the next one comes only after the fill went below the setting again.
 *  Nothing is due while the agent cannot act on it (agentCompact off, or its
 *  own floor not reached) or has already scheduled a compaction. */
export function takeCompactReminder(
  key: string,
  fill: ContextFill,
  settings: CompactReminderSettings,
  compose: (tokens: number, window: number | null) => string,
): string | null {
  const agent = parseAgentCompactValue(settings.agentCompact);
  const point = parseCompactReminder(settings.compactReminder);
  const remindAt = point === null ? null : reminderFill(point, fill.window);
  if (fill.tokens === null || remindAt === null || agent.mode === "off") return null;
  if (fill.tokens < Math.max(remindAt, (agent.thresholdK ?? 0) * THOUSAND)) {
    reminded.delete(key);
    return null;
  }
  if (reminded.has(key) || peekPendingCompact(key) !== null) return null;
  reminded.add(key);
  return compose(fill.tokens, fill.window);
}

/** Arm a conversation's reminder again (its delivery failed). */
export function rearmCompactReminder(key: string): void {
  reminded.delete(key);
}

/** Arm every reminder of an ended session (main key and its loop keys). */
export function rearmCompactRemindersForSession(sessionId: string): void {
  for (const key of [...reminded]) {
    if (key === sessionId || key.startsWith(`${sessionId}|`)) reminded.delete(key);
  }
}
