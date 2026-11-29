// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ClaudeRow } from "../capture/grouper.js";
import type { MirroredRow } from "../storage/mirror.js";
// Fork-subagent detection: pure functions over captured rows. A fork loop's
// FIRST row is a copy of the parent's spawning tool_use (the Agent tool with
// subagent_type "fork"); the parent conversation is the one whose capture
// holds that tool_use id, and the fork point is the last parent row BEFORE
// the spawning assistant message (the message itself belongs to the fork —
// its copy is the fork's first row).

/** The spawning tool_use a fork loop's first row carries. */
export interface ForkSpawn {
  toolUseId: string;
}

/** The engine's first line of a fork transcript: a reference to the
 *  inherited parent context (the context itself is never copied). */
export interface ForkContextRef {
  agentId: string | null;
  parentSessionId: string;
  parentLastUuid: string;
  contextLength: number | null;
}

/** The read surface of a capture mirror the fork point needs. */
export interface ForkPointSource {
  arrivalOrder(): string[];
  rowByUuid(uuid: string): MirroredRow | undefined;
}

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown };

function blocksOf(row: unknown): Block[] {
  const message = (row as { message?: { content?: unknown } } | null)?.message;
  return Array.isArray(message?.content) ? (message.content as Block[]) : [];
}

function isAssistantRow(row: unknown): boolean {
  return (row as { message?: { type?: unknown } } | null)?.message?.type === "assistant";
}

/** Doors whose rows are engine plumbing around a conversation, never a turn
 *  of it (the grouper drops them). */
const NON_CONVERSATION_DOORS = new Set(["attachment", "hook-context", "notice", "queue", "note"]);

/** Whether a row is a turn of the conversation — an assistant row or a user
 *  row through a conversation door (attachments, hook context, notices,
 *  queue notifications and engine notes are not). */
export function isConversationRow(row: ClaudeRow): boolean {
  const type = (row as { message?: { type?: unknown } } | null)?.message?.type;
  if (type === "assistant") return true;
  return type === "user" && !NON_CONVERSATION_DOORS.has(String((row as { door?: unknown }).door));
}

function isForkToolUse(block: Block): block is Block & { id: string } {
  if (block.type !== "tool_use" || block.name !== "Agent" || typeof block.id !== "string") return false;
  const input = block.input as { subagent_type?: unknown } | null | undefined;
  return input?.subagent_type === "fork";
}

/** The fork spawn a row carries: an assistant row holding an Agent tool_use
 *  with subagent_type "fork" (null for any other row — a fresh subagent's
 *  first row is its prompt, never the spawning tool_use). */
export function forkSpawnOf(row: ClaudeRow): ForkSpawn | null {
  if (!isAssistantRow(row)) return null;
  for (const block of blocksOf(row)) {
    if (isForkToolUse(block)) return { toolUseId: block.id };
  }
  return null;
}

/** Whether a captured row holds a tool_use block with this id. */
function holdsToolUse(row: unknown, toolUseId: string): boolean {
  return blocksOf(row).some((block) => block.type === "tool_use" && block.id === toolUseId);
}

/** The uuid of the parent row holding the spawning tool_use (null when the
 *  mirror holds none). Scans from the tip backwards — the spawn is recent. */
function spawnRowIn(source: ForkPointSource, toolUseId: string): string | null {
  const order = source.arrivalOrder();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const uuid = order[i];
    if (uuid === undefined) continue;
    if (holdsToolUse(source.rowByUuid(uuid)?.row, toolUseId)) return uuid;
  }
  return null;
}

/**
 * The fork point in a parent mirror: the last row before the spawning
 * assistant message. Captured rows carry no message id, so the message is
 * the run of consecutive assistant rows ending at the tool_use row; the walk
 * follows each row's parent edge (the nearest earlier arrival where the edge
 * is unknown — the mirror's chain rule). Null when the mirror holds no row
 * with that tool_use id, or the message has nothing before it.
 */
export function forkPointIn(source: ForkPointSource, toolUseId: string): string | null {
  const spawnUuid = spawnRowIn(source, toolUseId);
  if (spawnUuid === null) return null;
  const order = source.arrivalOrder();
  const arrivalIndex = new Map(order.map((uuid, i) => [uuid, i] as const));
  const visited = new Set<string>();
  let at: string | null = spawnUuid;
  while (at !== null) {
    if (visited.has(at)) return null; // a corrupt edge cycle — no answer, no hang
    visited.add(at);
    const row = source.rowByUuid(at);
    if (row === undefined) return null;
    if (!isAssistantRow(row.row)) return at;
    const parent = row.parentUuid;
    if (parent !== null && source.rowByUuid(parent) !== undefined) {
      at = parent;
      continue;
    }
    const earlier: number = (arrivalIndex.get(at) ?? 0) - 1;
    at = earlier >= 0 ? (order[earlier] ?? null) : null;
  }
  return null;
}

/** A conversation that may be the fork's parent (main first, then the
 *  resident loops — the caller orders them). */
export interface ParentCandidate {
  key: string;
  agentId: string | null;
  source: ForkPointSource;
}

/** Where a fork buds off: the parent conversation and its last row the fork
 *  inherits. `basis` names which value won ("descriptor": read back from the
 *  fork's descriptor on a restore); `derivedUuid`/`refUuid` keep both for the
 *  file log (a mismatch is worth a line). */
export interface ForkPoint {
  parentKey: string;
  parentAgentId: string | null;
  parentLastUuid: string;
  basis: "derived" | "ref" | "descriptor";
  derivedUuid: string | null;
  refUuid: string | null;
}

/**
 * Resolve the fork point from the parent rows and the fork transcript's
 * reference (either may be missing). The parent is the first candidate whose
 * rows hold the spawning tool_use; the reference's uuid wins over the derived
 * one when that parent knows it. Without a derived parent, the reference
 * alone picks the first candidate that knows its uuid. Null when neither
 * source yields a known row (the base is pending or unavailable).
 */
export function resolveForkPoint(
  candidates: readonly ParentCandidate[],
  toolUseId: string,
  ref: ForkContextRef | null,
): ForkPoint | null {
  const refUuid = ref?.parentLastUuid ?? null;
  for (const candidate of candidates) {
    const derivedUuid = forkPointIn(candidate.source, toolUseId);
    if (derivedUuid === null) continue;
    const refKnown = refUuid !== null && candidate.source.rowByUuid(refUuid) !== undefined;
    const useRef = refKnown && refUuid !== derivedUuid;
    return {
      parentKey: candidate.key,
      parentAgentId: candidate.agentId,
      parentLastUuid: useRef && refUuid !== null ? refUuid : derivedUuid,
      basis: useRef ? "ref" : "derived",
      derivedUuid,
      refUuid,
    };
  }
  if (refUuid === null) return null;
  for (const candidate of candidates) {
    if (candidate.source.rowByUuid(refUuid) === undefined) continue;
    return {
      parentKey: candidate.key,
      parentAgentId: candidate.agentId,
      parentLastUuid: refUuid,
      basis: "ref",
      derivedUuid: null,
      refUuid,
    };
  }
  return null;
}

/** Whether a loop's transcript starts with a whole line that is no fork
 *  reference — then it never will (a fork's transcript opens with one); a
 *  line still being written answers nothing. */
export function opensWithoutForkRef(text: string): boolean {
  const newline = text.indexOf("\n");
  if (newline === -1) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(0, newline));
  } catch {
    return false;
  }
  return parsed !== null && typeof parsed === "object" && (parsed as { type?: unknown }).type !== "fork-context-ref";
}

/** Parse a fork transcript's text: its FIRST line must be the engine's
 *  fork-context-ref (null for any other shape — a fresh subagent's
 *  transcript, a truncated write, an unreadable line). */
export function parseForkContextRef(text: string): ForkContextRef | null {
  const newline = text.indexOf("\n");
  const first = (newline === -1 ? text : text.slice(0, newline)).trim();
  if (first.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    return null;
  }
  const ref = parsed as {
    type?: unknown;
    agentId?: unknown;
    parentSessionId?: unknown;
    parentLastUuid?: unknown;
    contextLength?: unknown;
  } | null;
  if (ref === null || typeof ref !== "object" || ref.type !== "fork-context-ref") return null;
  if (typeof ref.parentSessionId !== "string" || typeof ref.parentLastUuid !== "string") return null;
  if (ref.parentLastUuid.length === 0) return null;
  return {
    agentId: typeof ref.agentId === "string" ? ref.agentId : null,
    parentSessionId: ref.parentSessionId,
    parentLastUuid: ref.parentLastUuid,
    contextLength: typeof ref.contextLength === "number" ? ref.contextLength : null,
  };
}

/** A subagent's transcript path beside the session transcript:
 *  `<session transcript dir>/<sessionId>/subagents/agent-<agentId>.jsonl`
 *  (the separator follows the session transcript path's own). */
export function forkTranscriptPath(sessionTranscriptPath: string, sessionId: string, agentId: string): string {
  const cut = Math.max(sessionTranscriptPath.lastIndexOf("/"), sessionTranscriptPath.lastIndexOf("\\"));
  const sep = cut >= 0 ? (sessionTranscriptPath[cut] ?? "/") : "/";
  const dir = cut >= 0 ? sessionTranscriptPath.slice(0, cut) : ".";
  return [dir, sessionId, "subagents", `agent-${agentId}.jsonl`].join(sep);
}
