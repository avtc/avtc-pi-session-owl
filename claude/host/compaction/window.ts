// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The window a conversation's automatic compaction is measured against. The
// engine reports the model's own window, and only for the main conversation;
// a lower one the person configured (the environment variable, or settings'
// autoCompactWindow, per model or for all) is where the compaction really
// comes, and for a subagent on another model it is the only figure there is.

/** The settings the reading needs. */
interface WindowSettings {
  autoCompactWindow?: unknown;
  modelSettings?: Record<string, Record<string, unknown> | null | undefined> | null;
}

/** A positive token count, or null. */
function tokenCount(value: unknown): number | null {
  const count = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : null;
}

/** A model id as settings and responses both spell it: no case, no context
 *  suffix ("[1m]"), no release date. */
function modelKey(model: string): string {
  return model
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-\d{8}$/, "");
}

/** The compaction window configured for a model, or null. */
export function configuredCompactionWindow(
  model: string,
  settings: WindowSettings | null | undefined,
  envValue: string | null | undefined,
): number | null {
  const fromEnv = tokenCount(envValue);
  if (fromEnv !== null) return fromEnv;
  const entry = Object.entries(settings?.modelSettings ?? {}).find(([name]) => modelKey(name) === modelKey(model));
  return tokenCount(entry?.[1]?.autoCompactWindow) ?? tokenCount(settings?.autoCompactWindow);
}

/** The window to count from: the lower of the model's own and the configured
 *  one, or whichever is known. */
export function compactionWindow(modelWindow: number | null, configured: number | null): number | null {
  if (modelWindow === null || configured === null) return modelWindow ?? configured;
  return Math.min(modelWindow, configured);
}
