// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Who opened the main conversation's turn: the person, or a delivery that
// waited in the queue. turn.start carries only the turn's text, so the origin
// is read off the row the engine appends right before it — a background
// task's or another session's message keeps its prompt origin, and a
// teammate's message is a note the engine writes. The row counts only while
// its text IS the turn's text: anything unrecognized reads as the person's.

/** The prompt origins that are deliveries, never something a person typed. */
const DELIVERY_ORIGINS: ReadonlySet<string> = new Set([
  "task-notification",
  "peer",
  "peer-send-message",
  "coordinator",
]);

/** The session.append fields the reading needs. */
interface OpenerRow {
  door?: unknown;
  origin?: { kind?: unknown } | null;
  message?: { type?: unknown; content?: unknown } | null;
}

/** The newest row that can open a turn: its text, and whether it is a delivery. */
let newest: { text: string; delivery: boolean } | null = null;

/** The text of a row's blocks, joined the way a turn's text reads. */
function rowText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { type?: unknown; text?: unknown } | null) ?? {})
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** Note a main-conversation row as it is appended (other rows pass by). */
export function noteTurnOpener(row: OpenerRow): void {
  if (row.message?.type !== "user") return;
  if (row.door !== "prompt" && row.door !== "note") return;
  const kind = typeof row.origin?.kind === "string" ? row.origin.kind : "";
  newest = {
    text: rowText(row.message.content),
    delivery: row.door === "prompt" ? DELIVERY_ORIGINS.has(kind) : kind === "engine",
  };
}

/** Whether a turn starting with this text was opened by a queued delivery. */
export function isDeliveryTurn(text: string): boolean {
  return newest?.delivery === true && text !== "" && newest.text === text;
}

/** Forget the noted row (session end, test reset). */
export function clearTurnOpener(): void {
  newest = null;
}
