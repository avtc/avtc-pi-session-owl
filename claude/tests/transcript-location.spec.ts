// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Finding a session transcript that moved into another projects directory:
// either separator, FsEntry-shaped listings, the stale directory and plain
// files skipped, the newest copy taken, and only a file that is gone looked
// for.

import { describe, expect, test } from "vitest";
import * as state from "../host/state.js";
import {
  type FileStat,
  followMovedTranscript,
  relocatedTranscript,
  type TranscriptLocationIo,
  transcriptPathNow,
} from "../host/transcript-location.js";

function ioOver(dirs: Record<string, unknown[]>, files: Record<string, number>): TranscriptLocationIo {
  return {
    list: async (dir) => {
      const entries = dirs[dir];
      if (entries === undefined) throw new Error(`ENOENT: ${dir}`);
      return entries;
    },
    stat: async (path): Promise<FileStat | null> => {
      const mtimeMs = files[path];
      return mtimeMs === undefined ? null : { size: 1, mtimeMs };
    },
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
      { [`${projects}\\E--work--claude-worktrees-x\\sess-1.jsonl`]: 1 },
    );
    expect(await relocatedTranscript(`${projects}\\E--work\\sess-1.jsonl`, io)).toBe(
      `${projects}\\E--work--claude-worktrees-x\\sess-1.jsonl`,
    );
  });

  test("a directory related by name wins, the others are not even looked at; of several copies the newest", async () => {
    const dirs = {
      "/cfg/projects": ["A--other", "E--work--claude-worktrees-x", "E--work--claude-worktrees-y", "E--work"],
    };
    const stats: string[] = [];
    const base = ioOver(dirs, {
      "/cfg/projects/A--other/sess-1.jsonl": 9,
      "/cfg/projects/E--work--claude-worktrees-x/sess-1.jsonl": 5,
      "/cfg/projects/E--work--claude-worktrees-y/sess-1.jsonl": 7,
    });
    const io: TranscriptLocationIo = {
      list: base.list,
      stat: async (path) => {
        stats.push(path);
        return await base.stat(path);
      },
    };
    expect(await relocatedTranscript("/cfg/projects/E--work/sess-1.jsonl", io)).toBe(
      "/cfg/projects/E--work--claude-worktrees-y/sess-1.jsonl",
    );
    expect(stats.some((path) => path.includes("A--other"))).toBe(false);
  });

  test("leaving a worktree: the repository's own directory (the stale name extends it) is found", async () => {
    const io = ioOver(
      { "/cfg/projects": ["E--work", "E--work--claude-worktrees-x", "B--unrelated"] },
      { "/cfg/projects/E--work/sess-1.jsonl": 1 },
    );
    expect(await relocatedTranscript("/cfg/projects/E--work--claude-worktrees-x/sess-1.jsonl", io)).toBe(
      "/cfg/projects/E--work/sess-1.jsonl",
    );
  });

  test("with no related directory holding it, the newest copy anywhere else", async () => {
    const io = ioOver(
      { "/cfg/projects": ["A--one", "B--two", "E--work"] },
      { "/cfg/projects/A--one/sess-1.jsonl": 3, "/cfg/projects/B--two/sess-1.jsonl": 8 },
    );
    expect(await relocatedTranscript("/cfg/projects/E--work/sess-1.jsonl", io)).toBe(
      "/cfg/projects/B--two/sess-1.jsonl",
    );
  });

  test("never answers the stale directory itself; none found, or no listing, is null", async () => {
    const io = ioOver({ "/cfg/projects": ["E--work", "E--other"] }, { "/cfg/projects/E--work/sess-1.jsonl": 1 });
    expect(await relocatedTranscript("/cfg/projects/E--work/sess-1.jsonl", io)).toBeNull();
    expect(await relocatedTranscript("/elsewhere/E--work/sess-1.jsonl", io)).toBeNull();
    expect(await relocatedTranscript("sess-1.jsonl", io)).toBeNull();
  });
});

describe("followMovedTranscript", () => {
  test("a transcript found nowhere is not looked for again for a while", async () => {
    let listings = 0;
    const io: TranscriptLocationIo = {
      list: async () => {
        listings += 1;
        return ["E--a", "E--b"];
      },
      stat: async () => null,
    };
    const stale = "/cfg/projects/E--a/sess-miss.jsonl";
    expect(await followMovedTranscript("sess-miss", stale, io, 1_000)).toBeNull();
    expect(await followMovedTranscript("sess-miss", stale, io, 5_000)).toBeNull();
    expect(listings).toBe(1);
    expect(await followMovedTranscript("sess-miss", stale, io, 40_000)).toBeNull();
    expect(listings).toBe(2);
  });
});

describe("transcriptPathNow", () => {
  test("a stat failing some other way than a missing file keeps the path: nothing is looked for", async () => {
    let listings = 0;
    state.setCurrentTranscriptPath("/cfg/projects/E--busy/sess-busy.jsonl");
    const io: TranscriptLocationIo = {
      list: async () => {
        listings += 1;
        return ["E--copy"];
      },
      stat: async (path) => {
        if (path.includes("E--busy")) throw new Error("EBUSY: resource busy or locked");
        return { size: 1, mtimeMs: 1 };
      },
    };
    expect(await transcriptPathNow("sess-busy", io)).toBe("/cfg/projects/E--busy/sess-busy.jsonl");
    expect(listings).toBe(0);
  });
});
