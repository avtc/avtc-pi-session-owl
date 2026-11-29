// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Where the session's transcript lives now. Claude Code moves a session's
// transcript when the session enters a worktree — into the projects
// directory of the worktree's path — and the path the session start supplied
// then names nothing. The transcript keeps its file name (the session id), so
// a sibling projects directory holding that name is where it went.

import { log } from "../core/src/log.js";
import * as bridge from "./engine-bridge.js";
import * as state from "./state.js";

/** The fs calls the search needs (the platform's, by default). */
export interface TranscriptLocationIo {
  /** The entries of a directory: names, or FsEntry-shaped `{ name, kind }`. */
  list(dir: string): Promise<unknown>;
  /** Whether a file is there (a failed stat reads as not there). */
  exists(path: string): Promise<boolean>;
}

function platformIo(): TranscriptLocationIo {
  return {
    list: async (dir) => await bridge.currentServices().fsList(dir),
    exists: async (path) => {
      try {
        return (await bridge.currentServices().fsStat(path)) !== null;
      } catch {
        return false;
      }
    },
  };
}

function splitLast(path: string): { head: string; tail: string; separator: string } | null {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (at <= 0) return null;
  return { head: path.slice(0, at), tail: path.slice(at + 1), separator: path.charAt(at) };
}

/** A directory entry's name when it is a directory (or kind unknown). */
function dirNameOf(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry === null || typeof entry !== "object") return null;
  const { name, kind } = entry as { name?: unknown; kind?: unknown };
  if (typeof name !== "string" || (kind !== undefined && kind !== "dir")) return null;
  return name;
}

/** The transcript under another projects directory than `stalePath`'s —
 *  null when no other one holds its file name. */
export async function relocatedTranscript(
  stalePath: string,
  io: TranscriptLocationIo = platformIo(),
): Promise<string | null> {
  const file = splitLast(stalePath);
  const project = file === null ? null : splitLast(file.head);
  if (file === null || project === null) return null;
  let entries: unknown;
  try {
    entries = await io.list(project.head);
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const name = dirNameOf(entry);
    if (name === null || name === project.tail) continue;
    const candidate = `${project.head}${file.separator}${name}${file.separator}${file.tail}`;
    if (await io.exists(candidate)) return candidate;
  }
  return null;
}

/** Follow the session's transcript from a path that names nothing: when it
 *  moved, the session's path and its marker name the new file (returned);
 *  null when it is found nowhere. */
export async function followMovedTranscript(
  sessionId: string,
  stalePath: string,
  io: TranscriptLocationIo = platformIo(),
): Promise<string | null> {
  const moved = await relocatedTranscript(stalePath, io);
  if (moved === null) return null;
  if (state.getCurrentTranscriptPath() === stalePath) state.setCurrentTranscriptPath(moved);
  log.info(`transcript moved: ${stalePath} -> ${moved} (the session follows it)`);
  try {
    await bridge
      .currentServices()
      .fsWrite(state.sessionMarkerPath(sessionId), state.sessionMarkerJson(sessionId, moved));
  } catch (err) {
    log.info(`session marker rewrite failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return moved;
}

/** The session's transcript path as it stands now: the cached one while a
 *  file is there, else where it moved (the cached one when found nowhere). */
export async function transcriptPathNow(
  sessionId: string,
  io: TranscriptLocationIo = platformIo(),
): Promise<string | null> {
  const path = state.getCurrentTranscriptPath();
  if (path === null || (await io.exists(path))) return path;
  return (await followMovedTranscript(sessionId, path, io)) ?? path;
}
