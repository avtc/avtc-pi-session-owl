// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The fork registry's detection lifecycle: resolved at the first row from the
// parent rows (the reference line cross-checks), PENDING while neither source
// answers, settled from the reference on the timer lane, unavailable when it
// never resolves. Timer-lane callbacks are queued and run by the test.
import { beforeEach, describe, expect, test } from "vitest";
import type { ClaudeRow } from "../../host/capture/grouper.js";
import type { ForkPointSource, ParentCandidate } from "../../host/fork/detect.js";
import {
  _resetForks,
  detectFork,
  FORK_REF_RETRY_MS,
  forkGate,
  forkStateOf,
  isForkPending,
  releaseFork,
} from "../../host/fork/registry.js";
import type { MirroredRow } from "../../host/storage/mirror.js";

function row(uuid: string, parentUuid: string | null, type: "user" | "assistant", content: unknown[]): ClaudeRow {
  return { uuid, parentUuid, door: "x", origin: { kind: "x" }, message: { type, content } } as unknown as ClaudeRow;
}

function source(rows: readonly ClaudeRow[]): ForkPointSource {
  const byUuid = new Map<string, MirroredRow>(
    rows.map((r) => [r.uuid, { uuid: r.uuid, parentUuid: r.parentUuid, row: r }]),
  );
  return { arrivalOrder: () => rows.map((r) => r.uuid), rowByUuid: (u) => byUuid.get(u) };
}

const spawn = { type: "tool_use", id: "toolu_X", name: "Agent", input: { subagent_type: "fork", prompt: "p" } };
const mainRows = [
  row("u0", null, "user", [{ type: "text", text: "hi" }]),
  row("r1", "u0", "user", [{ type: "tool_result", tool_use_id: "t0", content: "ok" }]),
  row("a1", "r1", "assistant", [spawn]),
];

const refText = (parentLastUuid: string) =>
  `${JSON.stringify({ type: "fork-context-ref", agentId: "f1", parentSessionId: "s", parentLastUuid, contextLength: 3 })}\n`;

interface Io {
  files: Map<string, string>;
  timers: Array<{ ms: number; fn: () => void }>;
  candidates: ParentCandidate[];
}

function deps(io: Io) {
  return {
    candidates: () => io.candidates,
    transcriptPath: "/t/s/subagents/agent-f1.jsonl",
    readText: async (p: string) => {
      const text = io.files.get(p);
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      return text;
    },
    after: (ms: number, fn: () => void) => {
      io.timers.push({ ms, fn });
    },
  };
}

/** Run the next queued timer-lane callback and let its reads settle. */
async function tick(io: Io): Promise<number | undefined> {
  const next = io.timers.shift();
  if (next === undefined) return undefined;
  next.fn();
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  return next.ms;
}

let io: Io;

beforeEach(() => {
  _resetForks();
  io = { files: new Map(), timers: [], candidates: [{ key: "s", agentId: null, source: source(mainRows) }] };
});

describe("fork registry — detection at the first row", () => {
  test("the parent rows resolve the fork synchronously; the gate opens once the detection settles", async () => {
    const run = detectFork("s|f1", "toolu_X", deps(io));
    expect(isForkPending("s|f1")).toBe(true); // never baseless while the reference is read
    expect(forkGate("s|f1")).toBeDefined();
    const state = await run;
    expect(state).toMatchObject({ status: "detected", point: { parentKey: "s", parentLastUuid: "r1" } });
    await forkGate("s|f1");
    expect(forkGate("s|f1")).toBeUndefined();
    expect(io.timers).toHaveLength(0);
  });

  test("a readable reference that disagrees and is known to the parent wins", async () => {
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("u0"));
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "detected", point: { parentLastUuid: "u0", basis: "ref" } });
  });

  test("neither source answers: PENDING, then the reference read on the timer lane settles it", async () => {
    io.candidates = [];
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state.status).toBe("pending");
    expect(isForkPending("s|f1")).toBe(true);
    expect(await tick(io)).toBe(FORK_REF_RETRY_MS[0]);
    expect(isForkPending("s|f1")).toBe(true); // still unreadable — the next re-read is queued
    expect(io.timers).toHaveLength(1);
    io.candidates = [{ key: "s", agentId: null, source: source(mainRows) }];
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("r1"));
    await tick(io);
    expect(forkStateOf("s|f1")).toMatchObject({
      status: "detected",
      point: { parentLastUuid: "r1", basis: "derived" },
    });
    expect(io.timers).toHaveLength(0);
  });

  test("a reference no resident conversation knows settles as unavailable at once", async () => {
    io.candidates = [];
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("elsewhere"));
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state.status).toBe("unavailable");
    expect(isForkPending("s|f1")).toBe(false);
  });

  test("a reference that never becomes readable settles as unavailable after the last re-read", async () => {
    io.candidates = [];
    await detectFork("s|f1", "toolu_X", deps(io));
    const delays: number[] = [];
    for (;;) {
      const ms = await tick(io);
      if (ms === undefined) break;
      delays.push(ms);
    }
    expect(delays).toEqual([...FORK_REF_RETRY_MS]);
    expect(forkStateOf("s|f1")?.status).toBe("unavailable");
  });

  test("a release while PENDING stops the re-reads (a later detection is never overwritten)", async () => {
    io.candidates = [];
    await detectFork("s|f1", "toolu_X", deps(io));
    releaseFork("s|f1");
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("r1"));
    io.candidates = [{ key: "s", agentId: null, source: source(mainRows) }];
    await tick(io);
    expect(forkStateOf("s|f1")).toBeUndefined();
    expect(io.timers).toHaveLength(0);
  });
});
