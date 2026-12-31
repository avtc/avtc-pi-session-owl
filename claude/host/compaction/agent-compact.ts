// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The Claude host of agent-initiated compaction. The unified flow (both
// platforms): the owl_compact tool.call validates + stashes the notes for the
// conversation; the turn completes; the fire helper — deferred past the hook
// on the timer lane — calls $.session.compact with the notes as instructions
// (the session.compact event then runs owl's takeover, which consumes the
// stash and renders the notes into the summary); the continuation prompt is
// submitted once the compaction resolves, so the next turn starts on its own.
//
// A message queued during the turn starts the next turn before the deferred
// call runs, and the engine compacts only between turns. A turn a queued
// delivery opened (a background task's notification, a teammate's or another
// session's message) yields: it is cancelled before its model request, its
// boundary fires the compaction, and the continuation turn answers the
// delivery, whose row is already in the conversation. A turn the person
// opened runs, and the request waits for its boundary.

import {
  clearPendingCompact,
  deferPendingCompact,
  keepCompactNotes,
  OWL_COMPACT_CONTINUE_PROMPT,
  OWL_COMPACT_DISABLED_TEXT,
  OWL_COMPACT_SCHEDULED_TEXT,
  owlCompactBelowFloorText,
  type parseAgentCompactValue,
  peekPendingCompact,
  setPendingCompact,
} from "../../core/src/compaction/agent-compact-core.js";
import {
  type CompactReminderSettings,
  type ContextFill,
  compactNotesReminderText,
  compactReminderText,
  parseCompactReminder,
  rearmCompactReminder,
  takeCompactReminder,
} from "../../core/src/compaction/compact-reminder.js";

/** The tool result when a subagent calls owl_compact: the engine's compact
 *  call always compacts the main conversation, so a plugin cannot start a
 *  subagent's — its notes wait for the automatic one. */
export const OWL_COMPACT_NOTES_KEPT_TEXT =
  "notes kept: your context compacts automatically when it fills up, and the summary will carry them — continue your work; call again to replace them";

/** The tool result for a subagent whose automatic compaction is not owl's
 *  (session-owl is off for subagents): its notes would reach no summary. */
export const OWL_COMPACT_SUBAGENT_TEXT =
  "compaction not scheduled: subagent compaction can't be triggered by a plugin yet — continue your work";

/** How long the continuation waits past the compaction boundary: the
 *  window in which a user steer typed during compaction starts its turn
 *  (and the continuation becomes redundant). */
const FOLLOWUP_DEFER_MS = 600;

/** How long a starting turn waits for the boundary's own fire to be answered
 *  before it decides whether to yield (the engine refuses at once while a
 *  turn runs; a call still open past this is a compaction that runs). */
const FIRE_ANSWER_WAIT_MS = 1000;

/** The engine-call capsules the fire needs; each is spelled literally inside
 *  a handler-authored closure at the wiring (the scanner's rule). */
export interface AgentCompactFireDeps {
  /** `$.session.compact({ instructions })` — between turns. */
  sessionCompact: (input: { instructions: string }) => Promise<{ skip?: string }>;
  /** `$.prompt.submit({ text })` — the automatic continuation turn. */
  promptSubmit: (input: { text: string }) => Promise<unknown>;
  /** `$.clock.after(ms, cb)` — the timer lane past the hook. */
  clockAfter: (ms: number, cb: () => void) => unknown;
  /** Log seam (the file logger). */
  log: (message: string) => void;
  /** Re-check the context floor at fire time: true when the context sits
   *  BELOW the setting's floor (no threshold = never true). */
  belowFloor: () => boolean;
  /** Whether any main-conversation turn started after the given timestamp —
   *  one that took the boundary before the compact call (the request then
   *  waits for the next boundary). */
  turnStartedSince: (ts: number) => boolean;
  /** Whether a turn the PERSON opened started after the given timestamp —
   *  their steer owns the continuation (the follow-up then never submits). A
   *  queued delivery's turn does not: the agent still has its work to resume. */
  userTurnStartedSince: (ts: number) => boolean;
}

/** The capsules a yielding turn needs. */
export interface YieldTurnDeps extends Pick<AgentCompactFireDeps, "clockAfter" | "log" | "belowFloor"> {
  /** `$.turn.abort({ turnId })` — ends the running turn without a marker. */
  turnAbort: (input: { turnId: string }) => Promise<unknown>;
}

/** The tool.call serve: validate against the live setting and the context
 *  floor, stash the notes for the calling conversation, and answer. Nothing
 *  here compacts — the main conversation's fire waits for the turn boundary,
 *  and a subagent's notes for its automatic compaction. */
export function serveOwlCompactCall(
  input: { continue_notes?: unknown },
  deps: {
    /** The parsed live agentCompact setting. */
    setting: ReturnType<typeof parseAgentCompactValue>;
    /** Context tokens in thousands, or null when unknown. */
    contextTokensK: number | null;
    /** The conversation key the stash is filed under. */
    key: string;
    /** The calling loop's agentId; null for the main conversation. */
    agentId: string | null;
    /** Whether owl renders subagents' compactions (subagentMode is not off). */
    subagentsCompactHere: boolean;
  },
): { text: string; error: boolean } {
  if (deps.key === "" || deps.setting.mode === "off") {
    return { text: OWL_COMPACT_DISABLED_TEXT, error: true };
  }
  const notes = typeof input.continue_notes === "string" ? input.continue_notes : "";
  if (deps.agentId !== null) {
    if (!deps.subagentsCompactHere) return { text: OWL_COMPACT_SUBAGENT_TEXT, error: true };
    keepCompactNotes(deps.key, notes);
    return { text: OWL_COMPACT_NOTES_KEPT_TEXT, error: false };
  }
  if (
    deps.setting.thresholdK !== null &&
    deps.contextTokensK !== null &&
    deps.contextTokensK < deps.setting.thresholdK
  ) {
    return { text: owlCompactBelowFloorText(deps.contextTokensK, deps.setting.thresholdK), error: true };
  }
  setPendingCompact(deps.key, notes);
  return { text: OWL_COMPACT_SCHEDULED_TEXT, error: false };
}

/** The engine's refusals of a compact call because a turn holds the
 *  conversation (the call carries no error code — the message is the only
 *  mark). Every wording it has for that names the turn or says the
 *  conversation compacts between turns. */
const BOUNDARY_TAKEN_RE =
  /\bcompacts between turns\b|\ba turn (?:is in flight|is running|runs)\b|\ba newer turn began\b/i;

/** A compaction the person cancelled, as its skip or rejection reads. */
const CANCELLED_RE = /\b(?:cancell?ed|aborted)\b/i;

/** The conversations whose fire is in flight (one fire at a time each), with
 *  the promise that resolves once the engine answered it. */
const firing = new Map<string, Promise<void>>();

/** The turn each conversation cancelled for its pending compaction, until
 *  that turn's completion arrives. */
const yieldedTurns = new Map<string, string>();

/** The conversations holding a delivery whose turn yielded: the delivery is
 *  still unanswered, so the flow ends in a continuation turn even when the
 *  compaction does not stand. */
const unanswered = new Set<string>();

/** Drop every marker of one session (session end): a fire whose deferred
 *  callback never ran must not block the conversation's next fire forever. */
export function clearAgentCompactFiringForSession(sessionId: string): void {
  const prefix = `${sessionId}|`;
  for (const held of [firing, yieldedTurns, unanswered]) {
    for (const key of [...held.keys()]) {
      if (key === sessionId || key.startsWith(prefix)) held.delete(key);
    }
  }
}

/** Drop a conversation's request whole: the person decides what comes next. */
export function dropAgentCompact(key: string): void {
  clearPendingCompact(key);
  unanswered.delete(key);
}

/** Cancel a turn a queued delivery just opened, so the pending compaction
 *  gets the boundary. False (the turn runs, the request waits for its
 *  boundary) without a pending request, while the compaction itself already
 *  runs, below the context floor, or when the engine refuses the cancel. */
export async function yieldTurnToPendingCompact(
  key: string,
  turnId: string,
  setting: ReturnType<typeof parseAgentCompactValue>,
  deps: YieldTurnDeps,
): Promise<boolean> {
  if (peekPendingCompact(key) === null || setting.mode === "off") return false;
  const answered = firing.get(key);
  if (answered !== undefined) {
    // the boundary's own fire decides first: a refusal other than "a turn
    // runs" drops the request, and then there is nothing to yield to
    await Promise.race([answered, new Promise<void>((done) => void deps.clockAfter(FIRE_ANSWER_WAIT_MS, done))]);
    if (firing.has(key) || peekPendingCompact(key) === null) return false;
  }
  if (deps.belowFloor()) return false;
  yieldedTurns.set(key, turnId);
  try {
    await deps.turnAbort({ turnId });
    deps.log(`queued delivery's turn ${turnId} yielded to the pending agent-initiated compaction`);
    return true;
  } catch (err) {
    yieldedTurns.delete(key);
    deps.log(
      `queued delivery's turn kept the boundary (the compaction waits for the next one): ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Whether this completion is the turn the conversation cancelled for its
 *  compaction (its "aborted" is ours, not the person's interrupt). */
export function takeYieldedTurn(key: string, turnId: unknown): boolean {
  if (typeof turnId !== "string" || yieldedTurns.get(key) !== turnId) return false;
  yieldedTurns.delete(key);
  unanswered.add(key);
  return true;
}

/** Submit the continuation prompt, past the window in which a steer the user
 *  typed during compaction starts its turn (the continuation is redundant
 *  then and never submits). */
function submitContinuation(deps: AgentCompactFireDeps): void {
  const resolvedAt = Date.now();
  deps.clockAfter(FOLLOWUP_DEFER_MS, () => {
    void (async () => {
      if (deps.userTurnStartedSince(resolvedAt)) {
        deps.log("continuation prompt skipped: the user's own message owns the continuation");
        return;
      }
      try {
        await deps.promptSubmit({ text: OWL_COMPACT_CONTINUE_PROMPT });
      } catch (submitErr) {
        deps.log(`continuation prompt rejected: ${submitErr instanceof Error ? submitErr.message : String(submitErr)}`);
      }
    })();
  });
}

/** Fire the pending agent-initiated compaction for a conversation at its
 *  turn boundary. No pending request = a no-op. The compact call is deferred
 *  past the hook (the turn's own completion must settle first — a call inside
 *  the turn.complete handler still counts as "a turn runs" and rejects).
 *  The continuation prompt fires when the compaction stood; a veto (skip), a
 *  user abort, an unavailable service/provider, or any other failure ends the
 *  flow without one — the session stays where the failure left it — unless a
 *  delivery's turn yielded to this compaction: its message still needs an
 *  answer, so the continuation follows any end but the user's own cancel. A
 *  turn that took the boundary first keeps the request: the next
 *  main-conversation boundary fires it.
 *  Main conversation only: $.session.compact takes no
 *  agentId (the serve refuses subagent loops). Returns true when this call
 *  scheduled the fire: the boundary's own background stages then stand
 *  aside — the compaction's gate observes the same rows, and a run started
 *  here would only hold the lock the compaction is about to take. */
export function firePendingAgentCompact(
  key: string,
  setting: ReturnType<typeof parseAgentCompactValue>,
  deps: AgentCompactFireDeps,
): boolean {
  const pending = peekPendingCompact(key);
  if (pending === null) return false;
  if (setting.mode === "off" || firing.has(key)) {
    if (setting.mode === "off") dropAgentCompact(key);
    return false;
  }
  let answered: () => void = () => {};
  firing.set(
    key,
    new Promise<void>((resolve) => {
      answered = resolve;
    }),
  );
  const boundaryAt = Date.now();
  /** The compaction did not stand and will not be retried. */
  const giveUp = (why: string, cancelled: boolean): void => {
    const resume = unanswered.has(key) && !cancelled;
    deps.log(
      `agent-initiated compaction ${why} (${resume ? "the yielded delivery is answered next" : "no continuation"})`,
    );
    dropAgentCompact(key);
    if (resume) submitContinuation(deps);
  };
  deps.clockAfter(0, () => {
    void (async () => {
      try {
        if (deps.belowFloor()) {
          giveUp("not fired: context below the floor (re-checked at fire time)", false);
          return;
        }
        const result = await deps.sessionCompact({ instructions: pending.notes });
        if (typeof result?.skip === "string") {
          // a hook vetoed it (owl's own skip paths, a classic PreCompact
          // block) — the compaction did not stand
          giveUp(`skipped: ${result.skip}`, CANCELLED_RE.test(result.skip));
          return;
        }
        unanswered.delete(key);
        submitContinuation(deps);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (BOUNDARY_TAKEN_RE.test(message) || deps.turnStartedSince(boundaryAt)) {
          // another turn took the boundary first — the request waits for
          // the next one (the notes ride along unchanged)
          deferPendingCompact(key, pending);
          deps.log(`agent-initiated compaction deferred to the next turn boundary: ${message}`);
        } else {
          // a user abort, an unavailable service/provider — the compaction
          // did not stand
          giveUp(`rejected: ${message}`, CANCELLED_RE.test(message));
        }
      } finally {
        firing.delete(key);
        answered();
      }
    })();
  });
  return true;
}

/** After a model step: when the context reached the compactReminder setting,
 *  append a note asking the agent once to schedule a compaction (a subagent:
 *  to leave its notes for the automatic one). The engine delivers it with the
 *  next model request, inside the running turn, under the plugin's name. */
export async function remindToCompact(
  key: string,
  settings: CompactReminderSettings,
  deps: {
    /** Whether the conversation is a subagent's. */
    subagent: boolean;
    /** The conversation's fill after the step. */
    contextFill: () => Promise<ContextFill>;
    /** `$.session.append(...)` — the note. */
    appendNote: (text: string) => Promise<unknown>;
    log: (message: string) => void;
  },
): Promise<void> {
  if (parseCompactReminder(settings.compactReminder) === null) return;
  const compose = deps.subagent ? compactNotesReminderText : compactReminderText;
  const reminder = takeCompactReminder(key, await deps.contextFill(), settings, compose);
  if (reminder === null) return;
  try {
    await deps.appendNote(reminder);
    deps.log(`compaction reminder sent: ${reminder}`);
  } catch (err) {
    rearmCompactReminder(key);
    deps.log(`compaction reminder failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
