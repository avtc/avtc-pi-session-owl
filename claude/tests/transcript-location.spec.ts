// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Finding a session transcript that moved into another projects directory:
// either separator, FsEntry-shaped listings, the stale directory and plain
// files skipped.

import { describe, expect, test } from "vitest";
import { relocatedTranscript, type TranscriptLocationIo } from "../host/transcript-location.js";

function ioOver(dirs: Record<string, unknown[]>, files: readonly string[]): TranscriptLocationIo {
  return {
    list: async (dir) => {
      const entries = dirs[dir];
      if (entries === undefined) throw new Error(`ENOENT: ${dir}`);
      return entries;
    },
    exists: async (path) => files.includes(path),
  };
}

describe("relocatedTranscript", () => {
  test("a Windows path: the sibling projects directory holding the session's file", async () => {
    const projects = "C:\\Users\\me\\.claude\\projects";
    const io = ioOver(
      {
        [projects]: [
          { name: "E--work", kind: "dir" },
          { name: "notes.txt", kind: "file" },
          { name: "E--work--claude-worktrees-x", kind: "dir" },
        ],
      },
      [`${projects}\\E--work--claude-worktrees-x\\sess-1.jsonl`],
    );
    expect(await relocatedTranscript(`${projects}\\E--work\\sess-1.jsonl`, io)).toBe(
      `${projects}\\E--work--claude-worktrees-x\\sess-1.jsonl`,
    );
  });

  test("never answers the stale directory itself; none found, or no listing, is null", async () => {
    const io = ioOver({ "/cfg/projects": ["E--work", "E--other"] }, ["/cfg/projects/E--work/sess-1.jsonl"]);
    expect(await relocatedTranscript("/cfg/projects/E--work/sess-1.jsonl", io)).toBeNull();
    expect(await relocatedTranscript("/elsewhere/E--work/sess-1.jsonl", io)).toBeNull();
    expect(await relocatedTranscript("sess-1.jsonl", io)).toBeNull();
  });
});
