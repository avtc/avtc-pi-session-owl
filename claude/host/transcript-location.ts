// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Where the session's transcript lives now. Claude Code moves a session's
// transcript when the session enters a worktree — into the projects
// directory of the worktree's path — and the path the session start supplied
// then names nothing. The transcript keeps its file name (the session id), so
// a sibling projects directory holding that name is where it went. Only a
// file that is gone is looked for: a stat that fails some other way (a
// scanner or a sync client holding the file) proves nothing.

import { log } from "../core/src/log.js";
import * as bridge from "./engine-bridge.js";
import * as state from "./state.js";

/** A file's stat as the search reads it. */
export interface FileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

/** The fs calls the search needs (the platform's, by default). */
export interface TranscriptLocationIo {
  /** The entries of a directory: names, or FsEntry-shaped `{ name, kind }`. */
  list(dir: string): Promise<unknown>;
  /** A file's stat; null when the file is not there — any other failure
   *  rejects. */
  stat(path: string): Promise<FileStat | null>;
}

/** Whether a failed fs call says the path is not there. */
export function isMissingFileError(err: unknown): boolean {
  return /ENOENT|no such file/i.test(err instanceof Error ? err.message : String(err));
}

function platformIo(): TranscriptLocationIo {
  return {
    list: async (dir) => await bridge.currentServices().fsList(dir),
    stat: async (path) => {
      try {
        const st = (await bridge.currentServices().fsStat(path)) as { size?: unknown; mtimeMs?: unknown } | null;
        if (st === null || st === undefined) return null;
        return {
          size: typeof st.size === "number" ? st.size : 0,
          mtimeMs: typeof st.mtimeMs === "number" ? st.mtimeMs : 0,
        };
      } catch (err) {
        if (isMissingFileError(err)) return null;
        throw err;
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

/** The transcript under another projects directory than `stalePath`'s, null
 *  when none holds it. The directories related by name are looked at first
 *  — a worktree's extends its repository's, and leaving it goes back — and
 *  only when none of them holds it, every other one; of several copies in a
 *  group the newest. */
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
  const names = entries.map(dirNameOf).filter((name): name is string => name !== null && name !== project.tail);
  const related = (name: string): boolean => name.startsWith(project.tail) || project.tail.startsWith(name);
  const newestIn = async (group: readonly string[]): Promise<string | null> => {
    let best: { path: string; mtimeMs: number } | null = null;
    for (const name of group) {
      const candidate = `${project.head}${file.separator}${name}${file.separator}${file.tail}`;
      let st: FileStat | null;
      try {
        st = await io.stat(candidate);
      } catch {
        continue; // unreadable: not taken
      }
      if (st !== null && (best === null || st.mtimeMs > best.mtimeMs)) best = { path: candidate, mtimeMs: st.mtimeMs };
    }
    return best?.path ?? null;
  };
  return (await newestIn(names.filter(related))) ?? (await newestIn(names.filter((name) => !related(name))));
}

/** How long a transcript found nowhere is not looked for again (a session
 *  without one — not written yet, not kept — would scan every turn). */
const MISS_HOLD_MS = 30_000;
const misses = new Map<string, number>();

/** Follow the session's transcript from a path that names nothing: when it
 *  moved, the session's path and its marker name the new file (returned);
 *  null when it is found nowhere (not looked for again for a while). */
export async function followMovedTranscript(
  sessionId: string,
  stalePath: string,
  io: TranscriptLocationIo = platformIo(),
  now: number = Date.now(),
): Promise<string | null> {
  const missedAt = misses.get(stalePath);
  if (missedAt !== undefined && now - missedAt < MISS_HOLD_MS) return null;
  const moved = await relocatedTranscript(stalePath, io);
  if (moved === null) {
    misses.set(stalePath, now);
    return null;
  }
  misses.delete(stalePath);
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

/** The session's transcript path as it stands now: the cached one while its
 *  file is there (or its stat fails some other way), else where it moved
 *  (the cached one when found nowhere). */
export async function transcriptPathNow(
  sessionId: string,
  io: TranscriptLocationIo = platformIo(),
): Promise<string | null> {
  const path = state.getCurrentTranscriptPath();
  if (path === null) return null;
  try {
    if ((await io.stat(path)) !== null) return path;
  } catch {
    return path;
  }
  return (await followMovedTranscript(sessionId, path, io)) ?? path;
}
