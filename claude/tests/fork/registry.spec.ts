// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The fork registry's lifecycle: the fork point resolved at the first row
// from the parent rows (the reference line cross-checks), PENDING while
// neither source answers, settled from the reference on the timer lane,
// unavailable when it never resolves; a resolved point is cut into a base at
// once or once the parent's records are read, and the ready base's
// descriptor is persisted. Timer-lane callbacks are queued and run by the test.
import { beforeEach, describe, expect, test } from "vitest";
import type { ClaudeRow } from "../../host/capture/grouper.js";
import { type ForkBase, forkBaseFrom } from "../../host/fork/base.js";
import type { ForkPoint, ForkPointSource, ParentCandidate } from "../../host/fork/detect.js";
import {
  _resetForks,
  type BaseCut,
  DESCRIPTOR_WRITE_RETRY_MS,
  detectFork,
  FORK_REF_RETRY_MS,
  forkBaseFor,
  forkGate,
  forkPointsOf,
  forkStateOf,
  isForkPending,
  releaseFork,
} from "../../host/fork/registry.js";
import { createMemoryFs } from "../../host/storage/fs-adapter.js";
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

function baseAt(point: ForkPoint): ForkBase {
  return forkBaseFrom({
    point,
    parentSessionId: "s",
    parentDir: "/owl/s",
    rows: [],
    arrival: [],
    ownRecords: [],
    live: { producerId: "p-main", lastSeq: 4 },
    parentBase: null,
    createdAt: 1,
  });
}

interface Io {
  files: Map<string, string>;
  timers: Array<{ ms: number; fn: () => void }>;
  candidates: ParentCandidate[];
  cut: (point: ForkPoint) => BaseCut;
  persisted: ForkBase[];
  persistFails: boolean;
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
    cutBase: (point: ForkPoint) => io.cut(point),
    persist: async (base: ForkBase) => {
      if (io.persistFails) throw new Error("EACCES");
      io.persisted.push(base);
    },
  };
}

/** Let queued microtasks (reads, cut resolutions) settle. */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** Run the next queued timer-lane callback and let its reads settle. */
async function tick(io: Io): Promise<number | undefined> {
  const next = io.timers.shift();
  if (next === undefined) return undefined;
  next.fn();
  await settleMicrotasks();
  return next.ms;
}

let io: Io;

beforeEach(() => {
  _resetForks();
  io = {
    files: new Map(),
    timers: [],
    candidates: [{ key: "s", agentId: null, source: source(mainRows) }],
    cut: (point) => ({ kind: "ready", base: baseAt(point) }),
    persisted: [],
    persistFails: false,
  };
});

describe("fork registry — detection at the first row", () => {
  test("the parent rows resolve the fork synchronously; the gate opens once the detection settles", async () => {
    const run = detectFork("s|f1", "toolu_X", deps(io));
    expect(isForkPending("s|f1")).toBe(true); // never baseless while the reference is read
    expect(forkGate("s|f1")).toBeDefined();
    const state = await run;
    expect(state).toMatchObject({ status: "ready", point: { parentKey: "s", parentLastUuid: "r1" } });
    await forkGate("s|f1");
    expect(forkGate("s|f1")).toBeUndefined();
    expect(io.timers).toHaveLength(0);
  });

  test("a readable reference that disagrees and is known to the parent wins", async () => {
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("u0"));
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "ready", point: { parentLastUuid: "u0", basis: "ref" } });
  });

  test("neither source answers: PENDING, then the reference read on the timer lane settles it", async () => {
    io.candidates = [];
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "pending", point: null, rows: null });
    expect(isForkPending("s|f1")).toBe(true);
    expect(await tick(io)).toBe(FORK_REF_RETRY_MS[0]);
    expect(isForkPending("s|f1")).toBe(true); // still unreadable — the next re-read is queued
    expect(io.timers).toHaveLength(1);
    io.candidates = [{ key: "s", agentId: null, source: source(mainRows) }];
    io.files.set("/t/s/subagents/agent-f1.jsonl", refText("r1"));
    await tick(io);
    expect(forkStateOf("s|f1")).toMatchObject({
      status: "ready",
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

  test("a transcript whose first line is written and is no reference settles at once — no re-reads", async () => {
    // a loop's own later spawn of a fork, taken for its first row: its
    // transcript starts with its own first turn, never a fork reference
    io.candidates = [];
    io.files.set(
      "/t/s/subagents/agent-f1.jsonl",
      `${JSON.stringify({ type: "user", uuid: "x1", message: { role: "user", content: "a task" } })}\n`,
    );
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state.status).toBe("unavailable");
    expect(io.timers).toHaveLength(0);
  });

  test("a first line still being written is no answer: the reference is read again", async () => {
    io.candidates = [];
    io.files.set("/t/s/subagents/agent-f1.jsonl", '{"type":"fork-context-ref","parentSess');
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state.status).toBe("pending");
    expect(io.timers).toHaveLength(1);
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

describe("fork registry — the base cut at the fork point", () => {
  test("a base cut at once is ready and its descriptor is persisted once", async () => {
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state.status).toBe("ready");
    await settleMicrotasks();
    expect(io.persisted).toHaveLength(1);
    expect(io.persisted[0]?.parentLastUuid).toBe("r1");
  });

  test("a base whose parent records are read later stays PENDING with its rows, then turns ready", async () => {
    let resolveBase: (base: ForkBase | null) => void = () => {};
    const rows: MirroredRow[] = [{ uuid: "u0", parentUuid: null, row: {} }];
    io.cut = () => ({
      kind: "later",
      rows,
      base: new Promise<ForkBase | null>((resolve) => {
        resolveBase = resolve;
      }),
    });
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "pending", point: { parentLastUuid: "r1" }, rows });
    expect(isForkPending("s|f1")).toBe(true);
    expect(io.persisted).toHaveLength(0);
    const point = state.status === "pending" ? state.point : null;
    if (point === null) throw new Error("the point is known");
    resolveBase(baseAt(point));
    await settleMicrotasks();
    expect(forkStateOf("s|f1")?.status).toBe("ready");
    expect(io.persisted).toHaveLength(1);
  });

  test("a later cut that fails or finds nothing settles as unavailable (nothing persisted)", async () => {
    io.cut = () => ({ kind: "later", rows: [], base: Promise.reject(new Error("EIO")) });
    await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    expect(forkStateOf("s|f1")).toMatchObject({ status: "unavailable" });
    _resetForks();
    io.cut = () => ({ kind: "later", rows: [], base: Promise.resolve(null) });
    await detectFork("s|f2", "toolu_X", deps(io));
    await settleMicrotasks();
    expect(forkStateOf("s|f2")).toMatchObject({ status: "unavailable" });
    expect(io.persisted).toHaveLength(0);
  });

  test("a later cut landing after a release never resurrects the entry", async () => {
    let resolveBase: (base: ForkBase) => void = () => {};
    io.cut = () => ({
      kind: "later",
      rows: [],
      base: new Promise<ForkBase>((resolve) => {
        resolveBase = resolve;
      }),
    });
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    releaseFork("s|f1");
    if (state.status !== "pending" || state.point === null) throw new Error("pending with a point");
    resolveBase(baseAt(state.point));
    await settleMicrotasks();
    expect(forkStateOf("s|f1")).toBeUndefined();
    expect(io.persisted).toHaveLength(0);
  });

  test("a parent that cannot be cut makes the base unavailable", async () => {
    io.cut = () => ({ kind: "none", reason: "the parent holds no storage" });
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "unavailable", reason: "the parent holds no storage" });
  });

  test("a cut that throws settles as unavailable — never PENDING for good", async () => {
    io.cut = () => {
      throw new Error("malformed parent row");
    };
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    expect(state).toMatchObject({ status: "unavailable" });
    expect(isForkPending("s|f1")).toBe(false);
  });

  test("a re-read whose settle throws settles as unavailable — never PENDING for good", async () => {
    io.candidates = [];
    await detectFork("s|f1", "toolu_X", deps(io));
    io.candidates = [{ key: "s", agentId: null, source: source(mainRows) }];
    io.cut = () => {
      throw new Error("malformed parent row");
    };
    await tick(io);
    expect(forkStateOf("s|f1")).toMatchObject({ status: "unavailable" });
  });

  test("a later cut whose assembly throws settles as unavailable", async () => {
    io.cut = () => ({
      kind: "later",
      rows: [],
      base: Promise.resolve().then(() => {
        throw new Error("assembly failed");
      }),
    });
    await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    expect(forkStateOf("s|f1")).toMatchObject({ status: "unavailable" });
  });

  test("a failed descriptor write keeps the base ready and is written again on the timer lane", async () => {
    io.persistFails = true;
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    expect(state.status).toBe("ready");
    expect(forkStateOf("s|f1")?.status).toBe("ready");
    expect(io.persisted).toHaveLength(0);
    // the loop may hand off meanwhile: its descriptor still defines its base
    releaseFork("s|f1");
    io.persistFails = false;
    expect(await tick(io)).toBe(DESCRIPTOR_WRITE_RETRY_MS[0]);
    expect(io.persisted.map((b) => b.parentLastUuid)).toEqual(["r1"]);
    expect(io.timers).toHaveLength(0);
  });

  test("a base whose descriptor is not written yet outlives the loop's release: a resolution then serves it", async () => {
    io.persistFails = true;
    const state = await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    const detected = state.status === "ready" ? state.base : null;
    expect(detected).not.toBeNull();
    releaseFork("s|f1"); // the loop hands off while its descriptor waits for a re-write
    // no descriptor on disk: the base the detection cut still answers
    const files = { fs: createMemoryFs().adapter, dir: "/owl/s-f1" };
    expect(await forkBaseFor("s|f1", files)).toBe(detected);
    // once written, the descriptor defines the base again (nothing kept in memory)
    io.persistFails = false;
    await tick(io);
    expect(io.persisted).toHaveLength(1);
    releaseFork("s|f1");
    expect(await forkBaseFor("s|f1", files)).toBeNull(); // this disk holds none
  });

  test("a resolution waiting on a PENDING base answers no base when the session ends — it never hangs", async () => {
    io.candidates = [];
    await detectFork("s|f1", "toolu_X", deps(io)); // PENDING: its reference re-reads are queued
    expect(isForkPending("s|f1")).toBe(true);
    const resolving = forkBaseFor("s|f1", { fs: createMemoryFs().adapter, dir: "/owl/s-f1" });
    await settleMicrotasks();
    _resetForks(); // session end
    expect(await resolving).toBeNull();
  });

  test("a descriptor re-write the session's end overtakes writes nothing", async () => {
    io.persistFails = true;
    await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    _resetForks(); // session end
    io.persistFails = false;
    await tick(io);
    expect(io.persisted).toHaveLength(0);
    expect(io.timers).toHaveLength(0);
  });

  test("a descriptor write that keeps failing stops after its last re-write", async () => {
    io.persistFails = true;
    await detectFork("s|f1", "toolu_X", deps(io));
    await settleMicrotasks();
    for (const ms of DESCRIPTOR_WRITE_RETRY_MS) expect(await tick(io)).toBe(ms);
    expect(io.timers).toHaveLength(0);
    expect(io.persisted).toHaveLength(0);
  });
});

describe("fork registry — the session's fork points", () => {
  test("a detected fork's point is known to its session and outlives the fork's handoff", async () => {
    await detectFork("s|f1", "toolu_X", deps(io));
    expect([...forkPointsOf("s")]).toEqual(["r1"]);
    expect(forkPointsOf("other").size).toBe(0);
    releaseFork("s|f1");
    expect([...forkPointsOf("s")]).toEqual(["r1"]);
    _resetForks(); // session end
    expect(forkPointsOf("s").size).toBe(0);
  });

  test("a fork whose base cannot be cut still branches at its point", async () => {
    io.cut = () => ({ kind: "none", reason: "the parent is gone" });
    await detectFork("s|f1", "toolu_X", deps(io));
    expect(forkStateOf("s|f1")?.status).toBe("unavailable");
    expect([...forkPointsOf("s")]).toEqual(["r1"]);
  });
});
