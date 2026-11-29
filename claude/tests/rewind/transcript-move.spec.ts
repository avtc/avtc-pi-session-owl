// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A session that enters a worktree has its transcript moved by Claude Code
// into another projects directory. The path the session start supplied then
// names nothing: the live chain finds the transcript where it went, follows
// it (the session's marker too), and keeps verifying.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { log } from "../../core/src/log.js";
import { getBinding } from "../../host/runs/bind.js";
import * as hostState from "../../host/state.js";
import { createHarness } from "../helpers/harness.js";

const harness = createHarness();

beforeEach(async () => {
  await harness.load();
  harness.env.set("CLAUDE_CONFIG_DIR", "/cfg");
});

let logged: string[] = [];
let warned: string[] = [];
beforeEach(() => {
  logged = [];
  warned = [];
  vi.spyOn(log, "info").mockImplementation((message: string) => {
    logged.push(message);
  });
  vi.spyOn(log, "warn").mockImplementation((message: string) => {
    warned.push(message);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function promptRow(uuid: string, text: string): Record<string, unknown> {
  return {
    uuid,
    door: "prompt",
    origin: { kind: "composer" },
    message: { type: "user", content: [{ type: "text", text }] },
  };
}

function fileRow(uuid: string, parentUuid: string | null, text: string): string {
  return JSON.stringify({
    uuid,
    parentUuid,
    sessionId: "sess-mv",
    timestamp: "2026-11-29T00:00:00.000Z",
    type: "user",
    message: { role: "user", content: text },
  });
}

const jsonl = (...rows: string[]) => `${rows.join("\n")}\n`;

const OLD = "/cfg/projects/E--work/sess-mv.jsonl";
const MOVED = "/cfg/projects/E--work--claude-worktrees-probe/sess-mv.jsonl";

async function turn(): Promise<void> {
  await harness.dispatch("turn.complete", { answer: "done", isAborted: false });
}

describe("a transcript moved into another projects directory", () => {
  test("the live chain follows it: the session's path and marker name the new file, and the chain keeps verifying", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-mv", transcript_path: OLD });
    await harness.dispatch("session.append", promptRow("u1", "hello"));
    await harness.fsWrite(OLD, jsonl(fileRow("u1", null, "hello")));
    await turn();
    // the session enters a worktree: the transcript moves, then grows there
    await harness.fsWrite(MOVED, jsonl(fileRow("u1", null, "hello"), fileRow("u2", "u1", "world")));
    harness.fsRemove(OLD);
    await harness.dispatch("session.append", promptRow("u2", "world"));
    await turn();
    await vi.waitFor(() => expect(hostState.getCurrentTranscriptPath()).toBe(MOVED), { timeout: 2000, interval: 5 });
    const marker = (await harness.fsRead(hostState.sessionMarkerPath("sess-mv"))) ?? "";
    expect(marker).toContain("claude-worktrees-probe");
    expect(logged.join("\n")).toMatch(/transcript moved/);
    expect(warned.join("\n")).not.toMatch(/live chain stat failed/); // a moved file is no failure
    // the chain goes on verifying at the new place: a rewind there is seen
    await harness.dispatch("session.append", promptRow("u3", "the edited branch"));
    await harness.fsWrite(MOVED, jsonl(fileRow("u1", null, "hello"), fileRow("u3", "u1", "the edited branch")));
    await turn();
    await vi.waitFor(() => expect(logged.join("\n")).toMatch(/live chain: rewind detected/), {
      timeout: 2000,
      interval: 5,
    });
  });

  test("a main-conversation load after the move reads the transcript where it went", async () => {
    const from = "/cfg/projects/E--load/sess-ld.jsonl";
    const to = "/cfg/projects/E--load--claude-worktrees-w/sess-ld.jsonl";
    await harness.fsWrite(from, jsonl(fileRow("l1", null, "hello")));
    await harness.dispatch("classic.SessionStart", { session_id: "sess-ld", transcript_path: from });
    await harness.fsWrite(to, jsonl(fileRow("l1", null, "hello")));
    harness.fsRemove(from);
    // a load of the main conversation (no turn boundary, no live-chain tick)
    const binding = getBinding("sess-ld", "sess-ld", null);
    binding.reprepareStore();
    await binding.pinCore();
    expect(hostState.getCurrentTranscriptPath()).toBe(to);
  });

  test("a transcript whose stat fails while it is there is never taken for moved — not even with a copy elsewhere", async () => {
    const held = "/cfg/projects/E--held/sess-held.jsonl";
    await harness.fsWrite(held, jsonl(fileRow("h1", null, "hello")));
    await harness.fsWrite("/cfg/projects/E--held--copy/sess-held.jsonl", jsonl(fileRow("h1", null, "hello")));
    await harness.dispatch("classic.SessionStart", { session_id: "sess-held", transcript_path: held });
    harness.fsRefuseStat(held); // a scanner holds the file
    try {
      await harness.dispatch("session.append", promptRow("h1", "hello"));
      await turn();
      // a main-conversation load too
      const binding = getBinding("sess-held", "sess-held", null);
      binding.reprepareStore();
      await binding.pinCore();
      await vi.waitFor(() => expect(logged.join("\n")).toMatch(/live chain/), { timeout: 2000, interval: 5 });
    } finally {
      harness.fsRefuseStat(null);
    }
    expect(hostState.getCurrentTranscriptPath()).toBe(held);
    expect(logged.join("\n")).not.toMatch(/transcript moved/);
    expect(warned.join("\n")).toMatch(/live chain stat failed: .*EBUSY/); // a held file is reported
  });

  test("a transcript found nowhere keeps the path the session start supplied", async () => {
    const gone = "/cfg/projects/E--work/sess-gone.jsonl";
    await harness.fsWrite("/cfg/projects/E--other/another-session.jsonl", jsonl(fileRow("x1", null, "other")));
    await harness.dispatch("classic.SessionStart", { session_id: "sess-gone", transcript_path: gone });
    await harness.dispatch("session.append", promptRow("g1", "hello"));
    await turn();
    await vi.waitFor(() => expect(logged.join("\n")).toMatch(/live chain: the transcript is absent/), {
      timeout: 2000,
      interval: 5,
    });
    expect(hostState.getCurrentTranscriptPath()).toBe(gone);
    expect(logged.join("\n")).not.toMatch(/transcript moved/);
  });
});
