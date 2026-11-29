// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
// The Observer run host port: per-chunk persistence cadence (an aborted
// chunk persists zero records), empty-verdict hole records, the
// mid-catch-up Builder fold, the live enabled gate, timeout classification,
// engine-failure propagation, and the usage ledger per chunk.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG, type SessionOwlConfig } from "../../core/src/config/schema.js";
import { buildChunks } from "../../core/src/format/chunk.js";
import { clearDetailsCache } from "../../core/src/format/details.js";
import { resetForNewSession } from "../../core/src/store/graph-store.js";
import { _resetCoreInstances } from "../../host/core-instances.js";
import { type FamilyClaims, familyClaimsFor } from "../../host/fork/claims.js";
import type { FamilyObservation, FamilyObservations } from "../../host/fork/reuse.js";
import { planObserverChunkCount, runObserver } from "../../host/runs/observer.js";
import { NO_OP_WIDGET, type StageWidget } from "../../host/runs/seams.js";
import { StageModelError } from "../../host/runs/stage-errors.js";
import { clearAllStageRuns, markContextBudgetHit, type StageRunState } from "../../host/stage/runs.js";
import { handleStageToolCall } from "../../host/stage/tools.js";
import type { EngineStageRunInput, StageRunResultLike } from "../../shims/pi-agent-core/index.js";
import {
  type Behavior,
  branchCustoms,
  entries,
  type FakeRunner,
  makeMemoryDumpFs,
  makeRunner,
  mem,
  msgEntry,
  PAD,
  type Rig,
  recorderWidget,
  rigUp,
} from "./helpers.js";

// Simulate the model calling record_observations through the real tool layer.
async function recordViaTool(agentId: string, observations: unknown[]): Promise<unknown> {
  return handleStageToolCall(
    { tool: "mcp__session-owl__record_observations", agentId, observations } as unknown as {
      tool: string;
      agentId?: string;
    },
    (id) => id === agentId,
  );
}

// ---- fixtures (shared rig from ./helpers.js; the Observer-specific
// SETTINGS + chunk-first-id + recordsId helpers stay local) --------------

const SETTINGS: SessionOwlConfig = {
  ...DEFAULT_CONFIG,
  observerThresholdTokens: 60, // every user+assistant group (~110 tok) flushes → one chunk per pair
  observerMaxTokens: 2000,
  llmCallTimeoutMs: 30_000,
};

/** Records `ids` (allowed entry ids) as one observation per id via the tool. */
const recordsIds =
  (ids: string[]): Behavior =>
  async (_input, agentId) => {
    await recordViaTool(
      agentId,
      ids.map((id) => ({ summary: `obs of ${id}`, importance: "med", sourceEntryIds: [id] })),
    );
    return {};
  };

/** The chunking the run itself computes (identical options → identical chunks),
 *  so scripted behaviors can cite ids their own chunk allows. */
function chunkFirstIds(unobserved: SessionEntry[]): string[][] {
  const chunks = buildChunks(unobserved, {
    tokenThreshold: SETTINGS.observerThresholdTokens,
    toolBlockCapTokens: SETTINGS.observerToolBlockCapTokens,
    includeThinking: SETTINGS.observerIncludeThinking,
    includeEntryId: true,
  });
  return chunks.map((c) => [...c.allowedIds]);
}

beforeEach(() => {
  mem.files.clear();
  _resetCoreInstances();
  resetForNewSession();
  clearDetailsCache();
  clearAllStageRuns();
});
// ---- the suite -------------------------------------------------------------

describe("runObserver — the stage dump", () => {
  test("owl's own synthetic rows are never observed (the compaction summary + the attributed-reasoning row)", async () => {
    // Both rows' content is BY CONSTRUCTION already-observed material: the
    // summary is the graph's own render; the attributed row copies pre-cut
    // thinking that was observed before the compaction. The observer must
    // skip them (their lead-ins are the discriminator — owl authored both).
    const unobserved = [
      msgEntry("s1", "# Memory\nYour session memory — the top level…", "user"),
      msgEntry("e1", `entry 1 ${PAD}`, "user"),
      msgEntry("a1", "Reasoning from earlier turns (attributed):\n\nsome pre-cut thinking", "assistant"),
      msgEntry("e2", `entry 2 ${PAD}`, "assistant"),
    ];
    const r = await rigUp("obs-own-rows", unobserved, true);
    const fx = makeRunner([recordsIds(["e1"]), recordsIds(["e2"])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    // the spawned runs carry ONLY the real rows — neither lead-in leaks
    const allPrompts = JSON.stringify(fx.calls.map((c) => c.messages));
    expect(allPrompts).not.toContain("# Memory");
    expect(allPrompts).not.toContain("Reasoning from earlier turns");
    expect(allPrompts).toContain("entry 1");
  });

  test("a batchWindow reports cumulative repair progress against the grand total", async () => {
    // the repair (re-observe) pre-computes one grand chunk total and places
    // each run after the chunks its predecessor ranges completed — the widget
    // then carries a single done/total across the whole repair
    const unobserved = [
      msgEntry("w1", `one ${PAD}`, "user"),
      msgEntry("w2", `two ${PAD}`, "assistant"),
      msgEntry("w3", `three ${PAD}`, "user"),
      msgEntry("w4", `four ${PAD}`, "assistant"),
    ];
    const r = await rigUp("obs-window", unobserved, true);
    const fx = makeRunner([recordsIds(["w1"]), recordsIds(["w3"])]);
    const widget = recorderWidget();
    await runObserver({
      core: r.core,
      store: r.store,
      settings: { ...SETTINGS, observerThresholdTokens: 1 },
      unobserved,
      signal: new AbortController().signal,
      widget,
      runStageFn: fx.runner,
      batchWindow: { offset: 3, total: 7 },
    });
    const lines = widget.calls.filter((c) => c.startsWith("start:observe:") || c.startsWith("batch:"));
    expect(lines[0]).toBe('start:observe:{"batch":{"done":3,"total":7}}');
    expect(lines.slice(1)).toEqual(["batch:4/7", "batch:5/7"]);
  });

  test("short-id mode: the chunk cites sequential shorts; a short citation persists the stored id", async () => {
    const U1 = "583da234-4f1d-4d21-854d-aaaaaaaaaaaa";
    const U2 = "583da234-4f1d-4d21-854d-bbbbbbbbbbbb";
    const unobserved = [msgEntry(U1, `one ${PAD}`, "user"), msgEntry(U2, `two ${PAD}`, "assistant")];
    const r = await rigUp("obs-short-id", unobserved, true);
    const fx = makeRunner([
      async (_i, agentId) => {
        await recordViaTool(agentId, [
          { summary: "obs via the short cite", importance: "med", sourceEntryIds: ["e1"] },
        ]);
        return {};
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    // the chunk prompt cites the chunk-scoped short, never the uuid
    const allPrompts = JSON.stringify(fx.calls.map((c) => c.messages));
    expect(allPrompts).toContain("entryId=e1");
    expect(allPrompts).not.toContain(U1);
    // the persisted record carries the STORED id
    const obs = branchCustoms(r, "session-owl.observation");
    expect(obs).toHaveLength(1);
    const record = (obs[0] as { records: { sourceEntryIds: string[] }[] }).records[0];
    expect(record.sourceEntryIds).toEqual([U1]);
  });

  test("debugDumpLimit > 0 flushes the archived chunks as ONE ring-slot dump", async () => {
    const unobserved = entries(4);
    const r = await rigUp("obs-dump-1", unobserved, true);
    const dump = makeMemoryDumpFs();
    const perChunk = chunkFirstIds(unobserved);
    const fx = makeRunner([recordsIds([perChunk[0][0]])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: { ...SETTINGS, debugDumpLimit: 1 },
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
      dumps: { fs: dump.fs, baseDir: "/owl-data", cwd: "E:\\obs" },
    });
    const text = dump.files.get("/owl-data/dumps/E-obs/observer-0.txt") ?? "";
    expect(text).toContain('<dump stage="observer" started="');
    expect(text).toContain("<chunk i=");
    // the header carries the REAL record tool contract (not a stub)
    expect(text).toContain("Record the observations worth keeping from this chunk.");
    expect(text.endsWith("</dump>\n")).toBe(true);
    // the cost seam rides the stage input: known family resolves, unknown nulls
    const rates = fx.calls[0]?.modelRates;
    expect(rates?.("claude-sonnet-4-6")).toEqual({ inputPerM: 3, outputPerM: 15 });
    expect(rates?.("mimo-v2.6-flash")).toBeNull();
  });
});

describe("runObserver — the machinery context-limit chunk boundary", () => {
  test("a chunk whose agent hit its context budget ends THAT pass; the run continues and the chunk's records persist", async () => {
    const unobserved = entries(9);
    const r = await rigUp("s-ctx-1", unobserved, true);
    const perChunk = chunkFirstIds(unobserved);
    expect(perChunk.length).toBeGreaterThanOrEqual(3);
    const fx2 = makeRunner([
      recordsIds([perChunk[0][0]]),
      async (_input, agentId: string) => {
        await recordViaTool(agentId, [
          { summary: `obs of ${perChunk[1][0]}`, importance: "med", sourceEntryIds: [perChunk[1][0]] },
        ]);
        return { aborted: true, abortReason: "context-limit" } as never;
      },
      recordsIds([perChunk[2][0]]),
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx2.runner,
    });
    // the run did NOT stop at the budget: all three chunks ran
    expect(fx2.calls.length).toBeGreaterThanOrEqual(3);
    const graph = r.core.store.getGraphStore().graph;
    // chunk 2's records persisted (the boundary keeps collected work)
    const records = [...graph.nodes.values()].filter((n) =>
      String((n as { summary?: unknown }).summary ?? "").includes(`obs of ${perChunk[1][0]}`),
    );
    expect(records.length).toBeGreaterThan(0);
  });

  test("a chunk whose run THROWS after the context-budget marker is a boundary, not a run failure (the engine encodes the vetoed request as stopReason error)", async () => {
    const unobserved = entries(9);
    const r = await rigUp("s-ctx-2", unobserved, true);
    const perChunk = chunkFirstIds(unobserved);
    expect(perChunk.length).toBeGreaterThanOrEqual(3);
    const fx3 = makeRunner([
      recordsIds([perChunk[0][0]]),
      async (_input, agentId: string) => {
        await recordViaTool(agentId, [
          { summary: `obs of ${perChunk[1][0]}`, importance: "med", sourceEntryIds: [perChunk[1][0]] },
        ]);
        markContextBudgetHit(agentId);
        throw new StageModelError("stage engine failure (error):");
      },
      recordsIds([perChunk[2][0]]),
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx3.runner,
    });
    expect(fx3.calls.length).toBeGreaterThanOrEqual(3);
    const graph = r.core.store.getGraphStore().graph;
    const records = [...graph.nodes.values()].filter((n) =>
      String((n as { summary?: unknown }).summary ?? "").includes(`obs of ${perChunk[1][0]}`),
    );
    expect(records.length).toBeGreaterThan(0);
  });
});

describe("runObserver — per-chunk persistence (Defect-A)", () => {
  test("a 3-chunk run persists after chunks 1 and 2; chunk 3 aborts with ZERO records (no verdict for it)", async () => {
    const unobserved = entries(9);
    const r = await rigUp("s-a", unobserved, true);
    const controller = new AbortController();
    const perChunk = chunkFirstIds(unobserved);
    expect(perChunk.length).toBeGreaterThanOrEqual(3); // the abort lands on a LATER chunk
    const fx2 = makeRunner([
      recordsIds([perChunk[0][0]]),
      recordsIds([perChunk[1][0]]),
      async () => {
        controller.abort(); // the abort lands mid-chunk-3 (before its persist)
        return { aborted: true, abortReason: "signal" };
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: controller.signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx2.runner,
      // the production seam shape: flush writes the batch, refresh re-folds
      // the live ctx so the just-durable records stay in the in-memory view
      flushLedger: async () => {
        await r.ledger.flush();
        await r.prepared.refresh();
      },
    });
    expect(fx2.calls.length).toBeGreaterThanOrEqual(3);
    const graph = r.core.store.getGraphStore().graph;
    // chunks 1-2 left real wrappers
    expect(graph.nodes.size).toBe(3); // nGoal + 2 wrappers
    // the branch carries exactly two observation records (chunk 3 wrote NONE)
    const obs = branchCustoms(r, "session-owl.observation");
    expect(obs).toHaveLength(2);
    expect(obs[0]).toMatchObject({ coversFromId: "e1", records: [expect.objectContaining({ summary: "obs of e1" })] });
    // the frontier advanced only through the last PERSISTED chunk
    expect(r.core.store.getGraphStore().observerFrontier).toBe(obs[1].coversUpToId);
    // per-chunk DURABILITY: the persisted records are on disk (ledger
    // flushed at each chunk), not sitting in the buffer
    expect(r.ledger.bufferedRecords()).toHaveLength(0);
    const persisted = (await mem.adapter.listDir("/cfg/session-owl/sessions/s-a")).filter((n) =>
      n.startsWith("ledger-"),
    );
    expect(persisted.length).toBeGreaterThanOrEqual(1);
  });

  test("flush cadence: N=5 chunk checkpoints + the run end = ceil(k/5) flushes, never one per record", async () => {
    // the unit-commit contract: a kill mid-run loses at most N=5 chunks of
    // LLM work (N counts observer CHUNKS, not extracted observations), a
    // trivial run pays exactly one flush at its final chunk
    const N = 5;
    // fixture math: groups are user/assistant PAIRS (~58 tokens each) and the
    // threshold flushes every 2 groups ⇒ k = size/4: 8→2, 24→6, 48→12
    // (ceil(k/5) = 1 / 2 / 3 — the middle and last sizes cross the N=5
    // checkpoint boundary)
    for (const size of [8, 24, 48]) {
      const unobserved = entries(size);
      const k = chunkFirstIds(unobserved).length;
      expect(k).toBeGreaterThanOrEqual(2); // probes must beat the ceil(k/5)=1 triviality
      const r = await rigUp(`cad-${size}`, unobserved);
      const fx = makeRunner([], true);
      let flushes = 0;
      await runObserver({
        core: r.core,
        store: r.store,
        settings: SETTINGS,
        unobserved,
        signal: new AbortController().signal,
        widget: NO_OP_WIDGET,
        runStageFn: fx.runner,
        flushLedger: async () => {
          flushes += 1;
        },
      });
      expect(flushes).toBe(Math.ceil(k / N));
    }
  });

  test("a record-bearing chunk that aborts still persists its records (genuine verdicts)", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-b", unobserved, true);
    const controller = new AbortController();
    const fx = makeRunner([
      async (_i, agentId) => {
        await recordViaTool(agentId, [{ summary: "obs of e1", importance: "med", sourceEntryIds: ["e1"] }]);
        controller.abort();
        return { aborted: true, abortReason: "signal" };
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(2),
      signal: controller.signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    const graph = r.core.store.getGraphStore().graph;
    expect(graph.nodes.size).toBe(2); // nGoal + the wrapper
    expect(branchCustoms(r, "session-owl.observation")).toHaveLength(1);
  });

  test("a 0-record chunk persists an EMPTY-VERDICT hole record (never re-observed automatically)", async () => {
    const unobserved = entries(3);
    const r = await rigUp("s-c", unobserved, true);
    const fx = makeRunner([async () => ({})]); // the model records nothing
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(3),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: () => {},
      runStageFn: fx.runner,
    });
    const obs = branchCustoms(r, "session-owl.observation");
    expect(obs.length).toBeGreaterThanOrEqual(1);
    expect(obs[0]).toMatchObject({ records: [], tokenCount: 0 });
    // the frontier advanced past the hole — a re-run covers nothing
    expect(r.core.store.getGraphStore().observerFrontier).not.toBeNull();
  });

  test("a relay no-progress abort is a CHUNK VERDICT: accumulated records persist, no empty hole", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-np", unobserved, true);
    const fx = makeRunner([
      async (_i, agentId) => {
        await recordViaTool(agentId, [{ summary: "obs of e1", importance: "med", sourceEntryIds: ["e1"] }]);
        return { aborted: true, abortReason: "no-progress" };
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(2),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    const obs = branchCustoms(r, "session-owl.observation");
    expect(obs).toHaveLength(1);
    expect(obs[0].records).toHaveLength(1); // the degenerate stop kept its verdict
  });
});

describe("runObserver — validation + notify", () => {
  test("foreign source ids reject per-record; an all-bad chunk warns via notify", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-d", unobserved, true);
    const notes: string[] = [];
    const fx = makeRunner([
      async (_i, agentId) => {
        const out = (await recordViaTool(agentId, [
          { summary: "bad id one", importance: "med", sourceEntryIds: ["e998"] },
          { summary: "bad id two", importance: "med", sourceEntryIds: ["e999"] },
        ])) as { deny: string };
        // an ALL-rejected batch answers as a DENY — the engine delivers
        // deny text to the model as an ERROR result, never a success-shaped
        // ack
        expect(out.deny).toContain("rejected:");
        expect(out.deny).not.toContain("accepted:");
        return {};
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(2),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes.push(m),
      runStageFn: fx.runner,
    });
    expect(notes).toContain("Observer skipped a chunk: all observations cited invalid source ids");
  });

  test("schema-invalid importance and malformed source ids reject per-record (nothing accepted)", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-schema", unobserved, true);
    const consoleErrors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
    });
    try {
      const fx = makeRunner([
        async (_i, agentId) => {
          const out = (await recordViaTool(agentId, [
            { summary: "bogus importance", importance: "urgent", sourceEntryIds: ["e1"] },
            { summary: "string ids", importance: "med", sourceEntryIds: "e1" },
            { summary: "empty ids", importance: "med", sourceEntryIds: [] },
          ])) as { deny: string };
          expect(out.deny).toContain("rejected:");
          expect(out.deny).not.toContain("accepted: all");
          return {};
        },
      ]);
      await runObserver({
        core: r.core,
        store: r.store,
        settings: SETTINGS,
        unobserved,
        signal: new AbortController().signal,
        widget: NO_OP_WIDGET,
        notify: () => {},
        runStageFn: fx.runner,
      });
      // zero records landed from the malformed chunk
      const wrappers = [...r.core.store.getGraphStore().graph.nodes.values()].filter((n) => n.state === "new");
      expect(wrappers.length).toBe(0);
      // the all-rejected batch answers as a DENY (no result field): the
      // record-execute diagnostics line must not trip over it
      expect(consoleErrors.some((line) => line.includes("diagnostics failed"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test("each chunk's dump section closes (balanced forensics: <chunk> … </chunk>)", async () => {
    const unobserved = entries(9); // ≥3 chunks at threshold 60
    const r = await rigUp("s-close", unobserved, true);
    const fx = makeRunner([async () => ({}), async () => ({})]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: () => {},
      runStageFn: fx.runner,
    });
    expect(fx.agents.length).toBeGreaterThanOrEqual(2);
    for (const ag of fx.agents) {
      const sections = ag.dump.sections;
      const openers = sections.filter((x: string) => x.startsWith("<chunk ")).length;
      const closers = sections.filter((x: string) => x === "</chunk>\n").length;
      expect(openers).toBe(1);
      expect(closers).toBe(1);
    }
  });

  test("non-substantive summaries reject (punctuation-only is not an observation)", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-e", unobserved, true);
    const fx = makeRunner([
      async (_i, agentId) => {
        const out = (await recordViaTool(agentId, [
          { summary: "!!! ???", importance: "med", sourceEntryIds: ["e1"] },
        ])) as { deny: string };
        expect(out.deny).toContain("rejected:");
        return {};
      },
    ]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(2),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: () => {},
      runStageFn: fx.runner,
    });
    expect(branchCustoms(r, "session-owl.observation")[0].records).toHaveLength(0);
  });

  test("a zero-total run warns 'Observer returned no observations'", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-f", unobserved, true);
    const notes: string[] = [];
    const fx = makeRunner([async () => ({})]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(2),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes.push(m),
      runStageFn: fx.runner,
    });
    expect(notes).toContain("Observer returned no observations");
  });
});

describe("runObserver — gates, folding, failures", () => {
  test("disabled mid-run stops at the next chunk boundary (completed chunks durable)", async () => {
    const unobserved = entries(9);
    const r = await rigUp("s-g", unobserved, true);
    let enabled = true;
    const fx = makeRunner([recordsIds(["e1"]), recordsIds(["e3"])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(9),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      isEnabled: () => enabled,
      runStageFn: async (input) => {
        const out = await fx.runner(input);
        enabled = false; // the master switch flips after chunk 1 completes
        return out;
      },
    });
    expect(fx.calls).toHaveLength(1); // chunk 2 never ran
    expect(branchCustoms(r, "session-owl.observation")).toHaveLength(1);
  });

  test("the mid-catch-up Builder folds after a record-bearing chunk and the stage re-asserts", async () => {
    const unobserved = entries(6);
    const r = await rigUp("s-h", unobserved, true);
    const widget = recorderWidget();
    const builtAt: number[] = [];
    const fx = makeRunner([recordsIds(["e1"]), recordsIds(["e3"])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(6),
      signal: new AbortController().signal,
      widget,
      maybeBuild: async () => {
        builtAt.push(fx.calls.length);
        return true;
      },
      runStageFn: fx.runner,
    });
    expect(builtAt.length).toBeGreaterThanOrEqual(1);
    // after a built fold the observe stage re-asserts (start:observe appears twice)
    expect(widget.calls.filter((c) => c.startsWith("start:observe")).length).toBeGreaterThanOrEqual(2);
  });

  test("a relay timeout-class abort throws StageTimeoutError (skip-and-notify surface)", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-i", unobserved, true);
    const fx = makeRunner([async () => ({ timedOut: true })]);
    await expect(
      runObserver({
        core: r.core,
        store: r.store,
        settings: SETTINGS,
        unobserved: entries(2),
        signal: new AbortController().signal,
        widget: NO_OP_WIDGET,
        runStageFn: fx.runner,
      }),
    ).rejects.toThrow("Observer stopped: an LLM call exceeded the 30s time limit");
  });

  test("an engine failure (refused spawn) propagates unless the caller aborted", async () => {
    const unobserved = entries(2);
    const r = await rigUp("s-j", unobserved, true);
    const boom = new Error("stage engine failure (refusal): nope");
    const fx = makeRunner([
      async () => {
        throw boom;
      },
    ]);
    await expect(
      runObserver({
        core: r.core,
        store: r.store,
        settings: SETTINGS,
        unobserved: entries(2),
        signal: new AbortController().signal,
        widget: NO_OP_WIDGET,
        runStageFn: fx.runner,
      }),
    ).rejects.toThrow("stage engine failure (refusal)");
    // the same throw during a caller abort returns cleanly (no error)
    const controller = new AbortController();
    await expect(
      runObserver({
        core: r.core,
        store: r.store,
        settings: SETTINGS,
        unobserved: entries(2),
        signal: controller.signal,
        widget: NO_OP_WIDGET,
        runStageFn: async (_input) => {
          controller.abort();
          throw boom;
        },
      }),
    ).resolves.toBeUndefined();
  });

  test("per-chunk usage ledger persists (an interrupted run keeps the tally)", async () => {
    const unobserved = entries(6);
    const r = await rigUp("s-k", unobserved, true);
    const fx = makeRunner([recordsIds(["e1"]), recordsIds(["e3"])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: entries(6),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: async (input) => {
        input.onStageEnd?.({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 2, elapsedMs: 10 });
        return fx.runner(input);
      },
    });
    const usages = branchCustoms(r, "session-owl.usage");
    expect(usages.length).toBeGreaterThanOrEqual(1); // folded + persisted per chunk
    expect(r.core.store.getGraphStore().usageLedger.observe.turns).toBeGreaterThanOrEqual(1);
  });

  test("an empty gap returns without spawning (no chunks, no stage)", async () => {
    const unobserved = entries(0);
    const r = await rigUp("s-l", unobserved, true);
    const widget = recorderWidget();
    const fx = makeRunner([recordsIds(["e1"])]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved: [],
      signal: new AbortController().signal,
      widget,
      runStageFn: fx.runner,
    });
    expect(fx.calls).toHaveLength(0);
    expect(widget.calls).toEqual([]);
  });
});

describe("runObserver — the widget event wire", () => {
  test("the stage input's onEvent forwards the run's model-call events into the widget", async () => {
    const unobserved = entries(2);
    const r = await rigUp("obs-wire-1", unobserved, true);
    const seen: string[] = [];
    const widget: StageWidget = {
      ...NO_OP_WIDGET,
      onEvent: (e) => seen.push(String(e.type)),
    };
    const fx = makeRunner([recordsIds([chunkFirstIds(unobserved)[0][0]])]);
    const orig = fx.runner;
    const runner = async (input: EngineStageRunInput) => {
      // the real engine's stage run emits model-call events through the
      // input's onEvent sink — exercise the wire exactly as it does
      input.onEvent?.({ type: "message_start" } as never);
      input.onEvent?.({
        type: "message_end",
        message: {
          usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          model: "m",
        },
      } as never);
      return orig(input);
    };
    await runObserver({
      core: r.core,
      store: r.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget,
      runStageFn: runner,
      dumps: null,
    });
    expect(seen).toEqual(["message_start", "message_end"]);
  });
});

// ---- duplicate re-send protection (pi's seenAttempts ledger) ---------------

describe("runObserver — duplicate re-send protection", () => {
  /** One canonical record: cites the chunk's first allowed entry. */
  const REC = { summary: "Chose vitest for the run.", importance: "high", sourceEntryIds: ["e1"] };

  const wrappers = (r: Rig): number =>
    [...r.core.store.getGraphStore().graph.nodes.values()].filter((n) => n.state === "new").length;

  /** Run the chunks of `entryCount` entries (the rendered user entries are
   *  the allowed cites — two per chunk at threshold 60: the smallest pair of
   *  entries yields ONE chunk with a single allowed cite, four entries one
   *  chunk with two) whose first behavior makes one record_observations call
   *  per given batch; returns the tool acks (text + denied flag), the live
   *  run states, and the run's own rig for graph assertions. */
  async function runOneChunk(
    sessionId: string,
    calls: Record<string, unknown>[][],
    notes?: string[],
    entryCount = 2,
  ): Promise<{ acks: { text: string; denied: boolean }[]; agents: StageRunState[]; rig: Rig }> {
    const unobserved = entries(entryCount);
    const rig = await rigUp(sessionId, unobserved, true);
    const acks: { text: string; denied: boolean }[] = [];
    const fx = makeRunner([
      async (_i, agentId) => {
        for (const call of calls) {
          const out = (await recordViaTool(agentId, call)) as { result?: string; deny?: string };
          acks.push({ text: out.result ?? out.deny ?? "", denied: out.deny !== undefined });
        }
        return {};
      },
    ]);
    await runObserver({
      core: rig.core,
      store: rig.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes?.push(m),
      runStageFn: fx.runner,
    });
    return { acks, agents: fx.agents, rig };
  }

  test("rejects a re-send of an accepted record with an explanatory line; the record stays single", async () => {
    const { acks, agents, rig } = await runOneChunk("dup-warn", [[REC], [REC]]);
    expect(acks[0]).toEqual({ text: "accepted: all", denied: false });
    expect(acks[1]).toEqual({
      text: "rejected:\n#1: duplicate — this observation (same summary and source ids) was already recorded this pass",
      denied: true, // the only record of the batch was rejected
    });
    // the rejected re-send did not feed the relay's accepted counter
    expect(agents[0].acceptedRecords).toBe(1);
    // the chunk still completed normally: one wrapper + one single-record
    // observation entry, frontier advanced
    expect(wrappers(rig)).toBe(1); // the goal node is not "new"
    const obs = branchCustoms(rig, "session-owl.observation");
    expect(obs).toHaveLength(1);
    expect(obs[0].records).toHaveLength(1);
    expect(rig.core.store.getGraphStore().observerFrontier).toBe(obs[0].coversUpToId);
  });

  test("normalizes whitespace and id order: a reflowed re-send with reordered ids is still a duplicate", async () => {
    const { acks, rig } = await runOneChunk(
      "dup-norm",
      [
        [{ summary: "Chose vitest for  the run.", importance: "high", sourceEntryIds: ["e3", "e1"] }],
        [{ summary: "Chose vitest for the  run.", importance: "high", sourceEntryIds: ["e1", "e3"] }],
      ],
      undefined,
      4, // one chunk with two allowed cites
    );
    expect(acks[1].text).toContain("duplicate");
    expect(acks[1].denied).toBe(true);
    expect(wrappers(rig)).toBe(1);
  });

  test("importance is not part of the duplicate key: a same-summary re-send with another importance is still a duplicate", async () => {
    const { acks, rig } = await runOneChunk("dup-imp", [
      [REC],
      [{ summary: REC.summary, importance: "low", sourceEntryIds: [...REC.sourceEntryIds] }],
    ]);
    expect(acks[1].text).toContain("duplicate");
    expect(wrappers(rig)).toBe(1);
  });

  test("different source ids are not duplicates: both records land", async () => {
    const { acks, rig } = await runOneChunk(
      "dup-ids",
      [[REC], [{ ...REC, sourceEntryIds: ["e3"] }]],
      undefined,
      4, // one chunk with two allowed cites
    );
    expect(acks[1]).toEqual({ text: "accepted: all", denied: false });
    expect(wrappers(rig)).toBe(2);
  });

  test("a duplicate inside ONE batch: the second copy is rejected, the first lands (no abort)", async () => {
    const { acks, rig } = await runOneChunk("dup-batch", [[REC, REC]]);
    expect(acks[0]).toEqual({
      text: "accepted: #1\nrejected:\n#2: duplicate — this observation (same summary and source ids) was already recorded this pass",
      denied: false,
    });
    expect(wrappers(rig)).toBe(1);
  });

  test("a re-send AFTER the duplicate rejection aborts the chunk: deny ack, relay abort, nothing persisted, frontier unchanged, notify warning", async () => {
    const notes: string[] = [];
    const { acks, agents, rig } = await runOneChunk("dup-fatal", [[REC], [REC], [REC]], notes);
    // the fatal call answers as a deny carrying the abort line
    expect(acks[2]).toEqual({
      text: "rejected:\n#1: duplicate re-sent after rejection — aborting this chunk",
      denied: true,
    });
    // the relay wiring (pi's stopAfterTurn counterpart): the pass ends at the
    // next step boundary with the duplicate reason
    expect(agents[0].abortFlag).toBe(true);
    expect(agents[0].abortReason).toBe("duplicate");
    // nothing landed anywhere: no observation entry (no empty verdict either —
    // the range stays unobserved), no wrappers, frontier did not move
    expect(branchCustoms(rig, "session-owl.observation")).toHaveLength(0);
    expect(wrappers(rig)).toBe(0);
    expect(rig.core.store.getGraphStore().observerFrontier).toBeNull();
    expect(notes).toContain(
      "Observer aborted a chunk: the model re-sent an already-rejected duplicate. The chunk stays unobserved and will be retried",
    );
  });

  test("the fatal call denies even when the same batch also carried a fresh record (it gets discarded)", async () => {
    const { acks, agents, rig } = await runOneChunk("dup-fresh", [
      [REC],
      [REC],
      [REC, { summary: "Fresh fact.", importance: "med", sourceEntryIds: ["e1"] }],
    ]);
    expect(acks[2].denied).toBe(true);
    expect(acks[2].text).not.toContain("accepted:"); // the fresh record is discarded with the pass
    // the discarded fresh accept must not feed the relay's accepted counter
    // (a fed counter would reset the no-progress streak)
    expect(agents[0].acceptedRecords).toBe(1);
    expect(wrappers(rig)).toBe(0);
  });

  test("an aborted chunk stops the run: later chunks stay unobserved (the frontier cannot jump past the hole)", async () => {
    const unobserved = entries(9); // three chunks at threshold 60
    const perChunk = chunkFirstIds(unobserved);
    expect(perChunk.length).toBe(3);
    const rig = await rigUp("dup-stop", unobserved, true);
    const notes: string[] = [];
    const fx = makeRunner([
      async (_i, agentId) => {
        const rec = { summary: REC.summary, importance: REC.importance, sourceEntryIds: [perChunk[0][0]] };
        await recordViaTool(agentId, [rec]);
        await recordViaTool(agentId, [rec]);
        await recordViaTool(agentId, [rec]);
        return { aborted: true, abortReason: "duplicate" };
      },
      recordsIds([perChunk[1][0]]), // chunk 2 — must never run
    ]);
    await runObserver({
      core: rig.core,
      store: rig.store,
      settings: SETTINGS,
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes.push(m),
      runStageFn: fx.runner,
    });
    expect(fx.calls.length).toBe(1); // the run stopped at the aborted chunk
    expect(branchCustoms(rig, "session-owl.observation")).toHaveLength(0);
    expect(rig.core.store.getGraphStore().observerFrontier).toBeNull();
    expect(notes).toContain(
      "Observer aborted a chunk: the model re-sent an already-rejected duplicate. The chunk stays unobserved and will be retried",
    );
  });

  test("the aborted chunk's forensics still drain into the dump (the void persists nothing, the dump keeps the pass)", async () => {
    const unobserved = entries(2); // one chunk, one allowed cite
    const rig = await rigUp("dup-dump", unobserved, true);
    const dump = makeMemoryDumpFs();
    const fx = makeRunner([
      async (_i, agentId) => {
        await recordViaTool(agentId, [REC]);
        await recordViaTool(agentId, [REC]);
        await recordViaTool(agentId, [REC]);
        return { aborted: true, abortReason: "duplicate" };
      },
    ]);
    await runObserver({
      core: rig.core,
      store: rig.store,
      settings: { ...SETTINGS, debugDumpLimit: 1 },
      unobserved,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: () => {},
      runStageFn: fx.runner,
      dumps: { fs: dump.fs, baseDir: "/owl-data", cwd: "E:\\obs" },
    });
    // the per-chunk drain ran BEFORE the void return: the aborted chunk's
    // input + wrapper landed, the closer rode the run-end flush — the
    // wrappers stay balanced exactly as for a completed chunk
    const text = dump.files.get("/owl-data/dumps/E-obs/observer-0.txt") ?? "";
    expect(text).toContain('<dump stage="observer" started="');
    expect(text).toContain("<input>");
    expect(text).toContain('<chunk i="1/1">');
    expect(text).toContain("</chunk>");
    expect(text.endsWith("</dump>\n")).toBe(true);
    // ...while NOTHING persisted from the voided pass
    expect(branchCustoms(rig, "session-owl.observation")).toHaveLength(0);
    expect(rig.core.store.getGraphStore().observerFrontier).toBeNull();
  });
});

describe("runObserver — fork-point segments", () => {
  // a threshold no gap here reaches: without a cut the whole gap is ONE chunk
  const WHOLE = { ...SETTINGS, observerThresholdTokens: 100_000 };
  const tail = () => [msgEntry("t1", `shared ${PAD}`, "user"), msgEntry("t2", `shared ${PAD}`, "user")];

  /** Every chunk's coverage range, in order (a 0-record chunk persists its range too). */
  async function chunkRanges(sessionId: string, gap: SessionEntry[], splitAfter?: ReadonlySet<string>) {
    const r = await rigUp(sessionId, gap, true);
    const fx = makeRunner([async () => ({})]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: WHOLE,
      unobserved: gap,
      splitAfter,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: () => {},
      runStageFn: fx.runner,
    });
    return branchCustoms(r, "session-owl.observation").map((o) => [o.coversFromId, o.coversUpToId]);
  }

  test("no chunk straddles a fork point; the stretch the fork shares with its parent chunks the same in both", async () => {
    const parentGap = [...tail(), msgEntry("p3", `parent's own ${PAD}`, "user")];
    const forkGap = [...tail(), msgEntry("f3", `fork's own ${PAD}`, "user")];
    const point = new Set(["t2"]);
    const parent = await chunkRanges("obs-fork-parent", parentGap, point);
    const fork = await chunkRanges("obs-fork-child", forkGap, point);
    expect(parent).toEqual([
      ["t1", "t2"],
      ["p3", "p3"],
    ]);
    expect(fork).toEqual([
      ["t1", "t2"],
      ["f3", "f3"],
    ]);
  });

  test("no cut: the gap chunks as a whole, unchanged", async () => {
    const gap = [...tail(), msgEntry("p3", `parent's own ${PAD}`, "user")];
    expect(await chunkRanges("obs-fork-none", gap)).toEqual([["t1", "p3"]]);
    expect(await chunkRanges("obs-fork-empty", gap, new Set())).toEqual([["t1", "p3"]]);
  });

  test("the repair plan counts the chunks the run makes with the same cuts", () => {
    const gap = [...tail(), msgEntry("p3", `parent's own ${PAD}`, "user")];
    expect(planObserverChunkCount(gap, WHOLE, new Set())).toBe(1);
    expect(planObserverChunkCount(gap, WHOLE, new Set(["t2"]))).toBe(2);
  });
});

describe("runObserver — the family's observations of a shared stretch", () => {
  // one chunk per segment: the shared tail, then the conversation's own entry
  const WHOLE = { ...SETTINGS, observerThresholdTokens: 100_000 };
  const gap = () => [
    msgEntry("t1", `shared ${PAD}`, "user"),
    msgEntry("t2", `shared ${PAD}`, "user"),
    msgEntry("p3", `own ${PAD}`, "user"),
  ];
  const SHARED = new Set(["t2"]);
  const sourceRecord = {
    id: "o99",
    summary: "the parent saw the tail",
    importance: "high",
    sourceEntryIds: ["t1", "t2"],
    timestamp: "2026-11-29T00:00:00.000Z",
    parentNode: "n42",
  };
  const familyWith = (from: string, upTo: string, records: unknown[]): FamilyObservations =>
    new Map([
      [
        from,
        [
          {
            from: "sess-parent",
            entry: { coversFromId: from, coversUpToId: upTo, records: records as never, tokenCount: 9 },
            ts: 0,
          },
        ],
      ],
    ]);

  /** One run over the gap; `cites` = the entry each model call records, in
   *  chunk order. */
  async function observe(
    sessionId: string,
    splitAfter: ReadonlySet<string>,
    familyObservations: () => Promise<FamilyObservations>,
    cites: string[],
  ) {
    const r = await rigUp(sessionId, gap(), true);
    const fx = makeRunner(cites.map((id) => recordsIds([id])));
    const widget = recorderWidget();
    await runObserver({
      core: r.core,
      store: r.store,
      settings: WHOLE,
      unobserved: gap(),
      splitAfter,
      familyObservations,
      signal: new AbortController().signal,
      widget,
      runStageFn: fx.runner,
    });
    const coverage = branchCustoms(r, "session-owl.observation") as Array<{
      coversFromId: string;
      coversUpToId: string;
      records: Array<{ id: string; summary: string; parentNode: string; sourceEntryIds: string[] }>;
    }>;
    return { r, fx, widget, coverage };
  }

  test("a shared segment imports the family's whole entry with fresh ids — no model call for it; the rest is observed", async () => {
    const { r, fx, widget, coverage } = await observe(
      "obs-reuse",
      SHARED,
      async () => familyWith("t1", "t2", [sourceRecord]),
      ["p3"],
    );
    expect(fx.calls).toHaveLength(1);
    expect(JSON.stringify(fx.calls[0]?.messages)).toContain("own");
    expect(JSON.stringify(fx.calls[0]?.messages)).not.toContain("shared");
    expect(coverage.map((c) => [c.coversFromId, c.coversUpToId])).toEqual([
      ["t1", "t2"],
      ["p3", "p3"],
    ]);
    const imported = coverage[0]?.records[0];
    expect(imported).toMatchObject({ summary: "the parent saw the tail", sourceEntryIds: ["t1", "t2"] });
    expect(imported?.id).not.toBe("o99");
    const wrapper = r.core.store.getGraphStore().graph.nodes.get(imported?.parentNode as never);
    expect(wrapper).toMatchObject({ summary: "the parent saw the tail", importance: "high", state: "new" });
    expect(r.core.store.getGraphStore().observerFrontier).toBe("p3");
    const lines = widget.calls.filter((c) => c.startsWith("start:observe:") || c.startsWith("batch:"));
    expect(lines).toEqual(['start:observe:{"batch":{"done":0,"total":2}}', "batch:1/2", "batch:2/2"]);
  });

  test("a family member's empty verdict imports as the empty verdict", async () => {
    const { fx, coverage } = await observe("obs-reuse-empty", SHARED, async () => familyWith("t1", "t2", []), ["p3"]);
    expect(fx.calls).toHaveLength(1);
    expect(coverage[0]).toMatchObject({ coversFromId: "t1", coversUpToId: "t2", records: [] });
  });

  test("a run that only imports empty verdicts asks no model and warns of nothing", async () => {
    const shared = gap().slice(0, 2);
    const r = await rigUp("obs-reuse-quiet", shared, true);
    const notes: string[] = [];
    const fx = makeRunner([]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: WHOLE,
      unobserved: shared,
      splitAfter: SHARED,
      familyObservations: async () => familyWith("t1", "t2", []),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes.push(m),
      runStageFn: fx.runner,
    });
    expect(fx.calls).toHaveLength(0);
    expect(notes).not.toContain("Observer returned no observations");
  });

  test("a run whose model returned nothing warns even when it imported records", async () => {
    const r = await rigUp("obs-reuse-warn", gap(), true);
    const notes: string[] = [];
    const fx = makeRunner([async () => ({})]);
    await runObserver({
      core: r.core,
      store: r.store,
      settings: WHOLE,
      unobserved: gap(),
      splitAfter: SHARED,
      familyObservations: async () => familyWith("t1", "t2", [sourceRecord]),
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      notify: (m) => notes.push(m),
      runStageFn: fx.runner,
    });
    expect(fx.calls).toHaveLength(1);
    expect(notes).toContain("Observer returned no observations");
  });

  test("the conversation's own stretch never imports — even an entry matching it", async () => {
    const { fx, coverage } = await observe(
      "obs-reuse-own",
      SHARED,
      async () => familyWith("p3", "p3", [{ ...sourceRecord, sourceEntryIds: ["p3"] }]),
      ["t1", "p3"],
    );
    expect(fx.calls).toHaveLength(2);
    expect(coverage.map((c) => c.records[0]?.summary)).toEqual(["obs of t1", "obs of p3"]);
  });

  test("the family is read only when the gap has a shared segment; a failed read observes every stretch", async () => {
    const family = vi.fn(async () => familyWith("t1", "t2", [sourceRecord]));
    const own = await observe("obs-reuse-none", new Set(), family, ["t1"]);
    expect(family).not.toHaveBeenCalled();
    expect(own.fx.calls).toHaveLength(1);
    const failed = await observe(
      "obs-reuse-fail",
      SHARED,
      async () => {
        throw new Error("unreadable");
      },
      ["t1", "p3"],
    );
    expect(failed.fx.calls).toHaveLength(2);
    expect(failed.coverage.map((c) => [c.coversFromId, c.coversUpToId])).toEqual([
      ["t1", "t2"],
      ["p3", "p3"],
    ]);
  });
});

describe("runObserver — claims over a shared stretch", () => {
  // one chunk per segment: the shared t1..t2, then the member's own entry
  const WHOLE = { ...SETTINGS, observerThresholdTokens: 100_000 };
  const SHARED = new Set(["t2"]);
  const OBSERVATION = "session-owl.observation";
  const shared = () => [msgEntry("t1", `shared ${PAD}`, "user"), msgEntry("t2", `shared ${PAD}`, "user")];
  const gapWith = (...own: string[]) => [...shared(), ...own.map((id) => msgEntry(id, `own ${PAD}`, "user"))];
  type Coverage = Array<{ coversFromId: string; coversUpToId: string; records: Array<{ summary: string }> }>;
  const coverageOf = (rig: Rig) => branchCustoms(rig, OBSERVATION) as unknown as Coverage;
  const rangesOf = (rig: Rig) => coverageOf(rig).map((c) => [c.coversFromId, c.coversUpToId]);
  /** What a member persisted, as the family read hands it to the others. */
  const familyOf = (rig: Rig, from: string) => async (): Promise<FamilyObservations> => {
    const byFirst = new Map<string, FamilyObservation[]>();
    for (const entry of coverageOf(rig) as never[]) {
      const first = (entry as { coversFromId: string }).coversFromId;
      byFirst.set(first, [...(byFirst.get(first) ?? []), { from, entry, ts: 0 }]);
    }
    return byFirst;
  };
  function opener() {
    const box = { open: () => {} };
    const opened = new Promise<void>((resolve) => {
      box.open = resolve;
    });
    return { opened, open: () => box.open() };
  }
  /** A model call that waits until `gate` opens (signalling `entered` first),
   *  then records `id`. */
  const gated =
    (entered: { open: () => void }, gate: Promise<void>, id: string | null): Behavior =>
    async (input, agentId) => {
      entered.open();
      await gate;
      return id === null ? {} : recordsIds([id])(input, agentId);
    };

  /** Resolvers of `waitingOf` per member key: called when that member finds a
   *  stretch claimed elsewhere — the moment it starts waiting. */
  const waiting = new Map<string, () => void>();
  /** Resolves once the member `key` waits on another member's claim. */
  const waitingOf = (key: string): Promise<void> =>
    new Promise<void>((resolve) => {
      waiting.set(key, resolve);
    });
  /** The member's claims, watched for its waits. */
  function claimsFor(sessionId: string, key: string): FamilyClaims {
    const inner = familyClaimsFor(sessionId, key);
    return {
      ...inner,
      heldElsewhere(ids) {
        const holder = inner.heldElsewhere(ids);
        if (holder !== null) waiting.get(key)?.();
        return holder;
      },
    };
  }

  function observeAs(
    rig: Rig,
    key: string,
    sessionId: string,
    unobserved: SessionEntry[],
    splitAfter: ReadonlySet<string>,
    fx: FakeRunner,
    family: () => Promise<FamilyObservations>,
    signal: AbortSignal,
    settings: SessionOwlConfig = WHOLE,
    widget: StageWidget = NO_OP_WIDGET,
  ): Promise<void> {
    return runObserver({
      core: rig.core,
      store: rig.store,
      settings,
      unobserved,
      splitAfter,
      familyObservations: family,
      familyClaims: claimsFor(sessionId, key),
      signal,
      widget,
      runStageFn: fx.runner,
    });
  }

  test("a member reaching a stretch another member observes waits out its claim, then imports it — one model call for the stretch", async () => {
    const sessionId = "claims-wait";
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const inCall = opener();
    const gate = opener();
    const forkDone = opener();
    let forkSettledDuringMainOwn = false;
    const mainFx = makeRunner(
      [
        gated(inCall, gate.opened, "t1"),
        async (input, agentId) => {
          // main's own call finishes only once the fork is done (bounded — a
          // fork still waiting on main's claim would never get there)
          forkSettledDuringMainOwn = await Promise.race([
            forkDone.opened.then(() => true),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
          ]);
          return recordsIds(["m3"])(input, agentId);
        },
      ],
      true,
      "main",
    );
    const forkFx = makeRunner([recordsIds(["f3"])], true, "fork");
    const live = new AbortController().signal;
    const mainRun = observeAs(main, "main", sessionId, gapWith("m3"), SHARED, mainFx, familyOf(fork, "fork"), live);
    await inCall.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      live,
    ).then(() => {
      forkDone.open();
    });
    await forkWaits;
    expect(forkFx.calls).toHaveLength(0); // the fork waits: its shared chunk is not sent
    gate.open();
    await Promise.all([mainRun, forkRun]);
    expect(mainFx.calls).toHaveLength(2);
    expect(forkFx.calls).toHaveLength(1);
    expect(JSON.stringify(forkFx.calls[0]?.messages)).not.toContain("shared");
    expect(rangesOf(fork)).toEqual([
      ["t1", "t2"],
      ["f3", "f3"],
    ]);
    expect(coverageOf(fork)[0]?.records.map((r) => r.summary)).toEqual(["obs of t1"]);
    // the claim ended with its stretch: the fork finished while main still
    // observed its own entry
    expect(forkSettledDuringMainOwn).toBe(true);
  });

  test("a claimant aborted mid-stretch leaves the stretch to the waiter, which observes it itself", async () => {
    const sessionId = "claims-abort";
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const inCall = opener();
    const gate = opener();
    const mainCtl = new AbortController();
    const mainFx = makeRunner([gated(inCall, gate.opened, null)], true, "main");
    const forkFx = makeRunner([recordsIds(["t1"]), recordsIds(["f3"])], true, "fork");
    const mainRun = observeAs(
      main,
      "main",
      sessionId,
      gapWith("m3"),
      SHARED,
      mainFx,
      familyOf(fork, "fork"),
      mainCtl.signal,
    );
    await inCall.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      new AbortController().signal,
    );
    await forkWaits;
    expect(forkFx.calls).toHaveLength(0);
    mainCtl.abort();
    gate.open();
    await Promise.all([mainRun, forkRun]);
    expect(rangesOf(main)).toEqual([]);
    expect(forkFx.calls).toHaveLength(2);
    expect(rangesOf(fork)).toEqual([
      ["t1", "t2"],
      ["f3", "f3"],
    ]);
    expect(coverageOf(fork)[0]?.records.map((r) => r.summary)).toEqual(["obs of t1"]);
  });

  test("a waiter aborted while it waits returns at once, holding no claim; the claimant is unaffected", async () => {
    const sessionId = "claims-waiter-abort";
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const inCall = opener();
    const gate = opener();
    const forkCtl = new AbortController();
    const mainFx = makeRunner([gated(inCall, gate.opened, "t1"), recordsIds(["m3"])], true, "main");
    const forkFx = makeRunner([recordsIds(["t1"]), recordsIds(["f3"])], true, "fork");
    const live = new AbortController().signal;
    const mainRun = observeAs(main, "main", sessionId, gapWith("m3"), SHARED, mainFx, familyOf(fork, "fork"), live);
    await inCall.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      forkCtl.signal,
    );
    await forkWaits; // the fork waits on main's claim — then it is aborted
    forkCtl.abort();
    await forkRun; // settles while main still holds its claim
    expect(forkFx.calls).toHaveLength(0);
    expect(rangesOf(fork)).toEqual([]);
    const probe = familyClaimsFor(sessionId, "probe");
    expect(probe.heldElsewhere(["t1", "t2"])?.key).toBe("main");
    gate.open();
    await mainRun;
    expect(probe.heldElsewhere(["t1", "t2", "m3", "f3"])).toBeNull();
    expect(rangesOf(main)).toEqual([
      ["t1", "t2"],
      ["m3", "m3"],
    ]);
  });

  test("a stretch another member released since the family was read is read again before it is observed", async () => {
    // the fork's gap starts with a stretch of its own family (s1, shared with
    // a grandchild); main observes t1..t2 meanwhile and releases it
    const sessionId = "claims-reread";
    const forkGap = [msgEntry("s1", `earlier ${PAD}`, "user"), ...gapWith("f3")];
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, forkGap, true);
    const inCall = opener();
    const gate = opener();
    const forkFx = makeRunner([gated(inCall, gate.opened, "s1"), recordsIds(["f3"])], true, "fork");
    const mainFx = makeRunner([recordsIds(["t1"]), recordsIds(["m3"])], true, "main");
    const live = new AbortController().signal;
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      forkGap,
      new Set(["s1", "t2"]),
      forkFx,
      familyOf(main, "main"),
      live,
    );
    await inCall.opened;
    await observeAs(main, "main", sessionId, gapWith("m3"), SHARED, mainFx, familyOf(fork, "fork"), live);
    gate.open();
    await forkRun;
    expect(forkFx.calls).toHaveLength(2); // its own two chunks — the shared stretch is main's
    expect(rangesOf(fork)).toEqual([
      ["s1", "s1"],
      ["t1", "t2"],
      ["f3", "f3"],
    ]);
    expect(coverageOf(fork)[1]?.records.map((r) => r.summary)).toEqual(["obs of t1"]);
  });

  test("a run moving on from a stretch it claimed lets go of it before it waits on the next one", async () => {
    // main's gap: the shared stretch, a later shared stretch, its own entry —
    // the fork's: the later stretch and its own entry (it covered the first
    // before); main observes the first while the fork observes the later one
    const sessionId = "claims-cross";
    const unique = () => [msgEntry("u1", `later ${PAD}`, "user"), msgEntry("u2", `later ${PAD}`, "user")];
    const mainGap = [...shared(), ...unique(), msgEntry("m3", `own ${PAD}`, "user")];
    const forkGap = [...unique(), msgEntry("f3", `own ${PAD}`, "user")];
    const main = await rigUp(`${sessionId}-main`, mainGap, true);
    const fork = await rigUp(`${sessionId}-fork`, forkGap, true);
    const mainInCall = opener();
    const mainGate = opener();
    const forkInCall = opener();
    const forkGate = opener();
    const mainFx = makeRunner([gated(mainInCall, mainGate.opened, "t1"), recordsIds(["m3"])], true, "main");
    const forkFx = makeRunner([gated(forkInCall, forkGate.opened, "u1"), recordsIds(["f3"])], true, "fork");
    const live = new AbortController().signal;
    const mainRun = observeAs(
      main,
      "main",
      sessionId,
      mainGap,
      new Set(["t2", "u2"]),
      mainFx,
      familyOf(fork, "fork"),
      live,
    );
    await mainInCall.opened;
    const forkRun = observeAs(fork, "fork", sessionId, forkGap, new Set(["u2"]), forkFx, familyOf(main, "main"), live);
    await forkInCall.opened;
    mainGate.open(); // main persists t1..t2 and reaches the fork's stretch
    const probe = familyClaimsFor(sessionId, "probe");
    // main waits holding nothing (awaited, not timed: the persist re-pins the core)
    await vi.waitFor(() => expect(probe.heldElsewhere(["t1", "t2"])).toBeNull(), { timeout: 2000, interval: 5 });
    expect(probe.heldElsewhere(["u1", "u2"])?.key).toBe("fork");
    expect(mainFx.calls).toHaveLength(1);
    forkGate.open();
    await Promise.all([mainRun, forkRun]);
    expect(mainFx.calls).toHaveLength(2); // t1..t2 and m3 — u1..u2 is the fork's
    expect(rangesOf(main)).toEqual([
      ["t1", "t2"],
      ["u1", "u2"],
      ["m3", "m3"],
    ]);
    expect(coverageOf(main)[1]?.records.map((r) => r.summary)).toEqual(["obs of u1"]);
  });

  test("a re-plan after a wait counts what it imports: the batch total is the imports plus the chunks observed", async () => {
    // main observes the shared stretch as one chunk; the fork (finer
    // chunks) had planned it as two — after the wait it imports main's one
    const sessionId = "claims-replan";
    const FINE = { ...SETTINGS, observerThresholdTokens: 1 };
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const inCall = opener();
    const gate = opener();
    const mainFx = makeRunner([gated(inCall, gate.opened, "t1"), recordsIds(["m3"])], true, "main");
    const forkFx = makeRunner([recordsIds(["f3"])], true, "fork");
    const widget = recorderWidget();
    const live = new AbortController().signal;
    const mainRun = observeAs(main, "main", sessionId, gapWith("m3"), SHARED, mainFx, familyOf(fork, "fork"), live);
    await inCall.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      live,
      FINE,
      widget,
    );
    await forkWaits;
    gate.open();
    await Promise.all([mainRun, forkRun]);
    expect(forkFx.calls).toHaveLength(1);
    expect(rangesOf(fork)).toEqual([
      ["t1", "t2"],
      ["f3", "f3"],
    ]);
    const batches = widget.calls.filter((c) => c.startsWith("start:") || c.startsWith("batch:"));
    expect(batches[0]).toContain('"total":3'); // planned: two chunks of the stretch + its own
    expect(batches.slice(1)).toEqual(["batch:0/2", "batch:1/2", "batch:2/2"]);
  });

  test.each([
    [
      "an engine failure",
      (): Partial<StageRunResultLike> => {
        throw new Error("stage engine failure (refusal): nope");
      },
    ],
    ["a timeout", (): Partial<StageRunResultLike> => ({ timedOut: true })],
  ])(
    "a claimant stopped by %s lets go of its claim: the waiter observes the stretch itself",
    async (_name, outcome) => {
      const sessionId = `claims-throw-${_name.replace(/\W/g, "")}`;
      const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
      const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
      const inCall = opener();
      const gate = opener();
      const mainFx = makeRunner(
        [
          async () => {
            inCall.open();
            await gate.opened;
            return outcome();
          },
        ],
        true,
        "main",
      );
      const forkFx = makeRunner([recordsIds(["t1"]), recordsIds(["f3"])], true, "fork");
      const live = new AbortController().signal;
      const mainRun = observeAs(main, "main", sessionId, gapWith("m3"), SHARED, mainFx, familyOf(fork, "fork"), live);
      const mainFailed = mainRun.then(
        () => false,
        () => true,
      );
      await inCall.opened;
      const forkWaits = waitingOf("fork");
      const forkRun = observeAs(fork, "fork", sessionId, gapWith("f3"), SHARED, forkFx, familyOf(main, "main"), live);
      await forkWaits;
      expect(forkFx.calls).toHaveLength(0);
      gate.open();
      expect(await mainFailed).toBe(true);
      await forkRun;
      expect(forkFx.calls).toHaveLength(2);
      expect(rangesOf(fork)).toEqual([
        ["t1", "t2"],
        ["f3", "f3"],
      ]);
      expect(familyClaimsFor(sessionId, "probe").heldElsewhere(["t1", "t2", "m3", "f3"])).toBeNull();
    },
  );

  test("a run disabled while it waits on a claim stops at once: no model call after the wait", async () => {
    const sessionId = "claims-disabled";
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const inCall = opener();
    const gate = opener();
    const mainCtl = new AbortController();
    const mainFx = makeRunner([gated(inCall, gate.opened, null)], true, "main");
    const forkFx = makeRunner([recordsIds(["t1"]), recordsIds(["f3"])], true, "fork");
    const mainRun = observeAs(
      main,
      "main",
      sessionId,
      gapWith("m3"),
      SHARED,
      mainFx,
      familyOf(fork, "fork"),
      mainCtl.signal,
    );
    await inCall.opened;
    let enabled = true;
    const forkWaits = waitingOf("fork");
    const forkRun = runObserver({
      core: fork.core,
      store: fork.store,
      settings: WHOLE,
      unobserved: gapWith("f3"),
      splitAfter: SHARED,
      familyObservations: familyOf(main, "main"),
      familyClaims: claimsFor(sessionId, "fork"),
      isEnabled: () => enabled,
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: forkFx.runner,
    });
    await forkWaits;
    enabled = false; // switched off while the fork waits
    mainCtl.abort(); // the claimant leaves the stretch unobserved
    gate.open();
    await Promise.all([mainRun, forkRun]);
    expect(forkFx.calls).toHaveLength(0);
    expect(rangesOf(fork)).toEqual([]);
  });

  test("a stretch's claim goes once its last chunk is persisted and flushed — before a Builder pass, before the rest", async () => {
    const sessionId = "claims-early";
    const rig = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const probe = familyClaimsFor(sessionId, "probe");
    const holderOfShared = () => probe.heldElsewhere(["t1", "t2"])?.key ?? null;
    const flushes: Array<string | null> = [];
    const builds: Array<string | null> = [];
    const fx = makeRunner([recordsIds(["t1"]), recordsIds(["m3"])], true, "main");
    await runObserver({
      core: rig.core,
      store: rig.store,
      settings: WHOLE,
      unobserved: gapWith("m3"),
      splitAfter: SHARED,
      familyObservations: async () => new Map(),
      familyClaims: familyClaimsFor(sessionId, "main"),
      flushLedger: async () => {
        flushes.push(holderOfShared());
      },
      maybeBuild: async () => {
        builds.push(holderOfShared());
        return false;
      },
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    // the stretch's records are on disk while it is still claimed (a waiter
    // reads them from the directory once the storage is released) …
    expect(flushes[0]).toBe("main");
    // … and no Builder pass runs under the claim
    expect(builds).toEqual([null, null]);
    expect(holderOfShared()).toBeNull();
  });

  test("a claimant stopped after part of a stretch: the waiter imports that part and observes only the rest", async () => {
    const sessionId = "claims-partial";
    const FINE = { ...SETTINGS, observerThresholdTokens: 1 }; // one chunk per entry
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    const firstIn = opener();
    const firstGate = opener();
    const secondIn = opener();
    const secondGate = opener();
    const mainCtl = new AbortController();
    const mainFx = makeRunner(
      [gated(firstIn, firstGate.opened, "t1"), gated(secondIn, secondGate.opened, null)],
      true,
      "main",
    );
    const forkFx = makeRunner([recordsIds(["t2"]), recordsIds(["f3"])], true, "fork");
    const mainRun = observeAs(
      main,
      "main",
      sessionId,
      gapWith("m3"),
      SHARED,
      mainFx,
      familyOf(fork, "fork"),
      mainCtl.signal,
      FINE,
    );
    await firstIn.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      new AbortController().signal,
      FINE,
    );
    await forkWaits; // nothing of the stretch is persisted yet
    firstGate.open(); // main persists t1 …
    await secondIn.opened;
    mainCtl.abort(); // … and stops inside t2
    secondGate.open();
    await Promise.all([mainRun, forkRun]);
    expect(rangesOf(main)).toEqual([["t1", "t1"]]);
    expect(forkFx.calls).toHaveLength(2); // t2 and its own entry — t1 is main's
    expect(rangesOf(fork)).toEqual([
      ["t1", "t1"],
      ["t2", "t2"],
      ["f3", "f3"],
    ]);
    expect(coverageOf(fork).map((c) => c.records.map((r) => r.summary))).toEqual([
      ["obs of t1"],
      ["obs of t2"],
      ["obs of f3"],
    ]);
  });

  test("a stretch of several chunks stays claimed through all of them; unawaited, its Builder passes run as usual", async () => {
    const sessionId = "claims-multi";
    const FINE = { ...SETTINGS, observerThresholdTokens: 1 }; // one chunk per entry
    const rig = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    // the run's claims, watched without asking about them (an ask is a wait)
    const inner = familyClaimsFor(sessionId, "main");
    let holding = false;
    const watched: FamilyClaims = {
      ...inner,
      claim(ids) {
        const release = inner.claim(ids);
        holding = true;
        return () => {
          holding = false;
          release();
        };
      },
    };
    const holderOfShared = () => (holding ? "main" : null);
    const heldInCalls: Array<string | null> = [];
    const builds: Array<string | null> = [];
    const recordAs =
      (id: string): Behavior =>
      async (input, agentId) => {
        heldInCalls.push(holderOfShared());
        return recordsIds([id])(input, agentId);
      };
    const fx = makeRunner([recordAs("t1"), recordAs("t2"), recordAs("m3")], true, "main");
    await runObserver({
      core: rig.core,
      store: rig.store,
      settings: FINE,
      unobserved: gapWith("m3"),
      splitAfter: SHARED,
      familyObservations: async () => new Map(),
      familyClaims: watched,
      maybeBuild: async () => {
        builds.push(holderOfShared());
        return false;
      },
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: fx.runner,
    });
    expect(heldInCalls).toEqual(["main", "main", null]); // both shared chunks under the claim
    // nobody waits on the claim: the Builder runs after every chunk, the
    // first one still under it
    expect(builds).toEqual(["main", null, null]);
  });

  test("while a member waits on a stretch's claim, no Builder pass runs before the claim is let go", async () => {
    const sessionId = "claims-awaited";
    const FINE = { ...SETTINGS, observerThresholdTokens: 1 }; // one chunk per entry
    const main = await rigUp(`${sessionId}-main`, gapWith("m3"), true);
    const fork = await rigUp(`${sessionId}-fork`, gapWith("f3"), true);
    // main's claims, watched without asking about them (an ask is a wait)
    const inner = familyClaimsFor(sessionId, "main");
    let holding = false;
    const watched: FamilyClaims = {
      ...inner,
      claim(ids) {
        const release = inner.claim(ids);
        holding = true;
        return () => {
          holding = false;
          release();
        };
      },
    };
    const holderOfShared = () => (holding ? "main" : null);
    const builds: Array<string | null> = [];
    const inCall = opener();
    const gate = opener();
    const mainFx = makeRunner([gated(inCall, gate.opened, "t1"), recordsIds(["t2"]), recordsIds(["m3"])], true, "main");
    const forkFx = makeRunner([recordsIds(["f3"])], true, "fork");
    const mainRun = runObserver({
      core: main.core,
      store: main.store,
      settings: FINE,
      unobserved: gapWith("m3"),
      splitAfter: SHARED,
      familyObservations: familyOf(fork, "fork"),
      familyClaims: watched,
      maybeBuild: async () => {
        builds.push(holderOfShared());
        return false;
      },
      signal: new AbortController().signal,
      widget: NO_OP_WIDGET,
      runStageFn: mainFx.runner,
    });
    await inCall.opened;
    const forkWaits = waitingOf("fork");
    const forkRun = observeAs(
      fork,
      "fork",
      sessionId,
      gapWith("f3"),
      SHARED,
      forkFx,
      familyOf(main, "main"),
      new AbortController().signal,
      FINE,
    );
    await forkWaits;
    gate.open();
    await Promise.all([mainRun, forkRun]);
    expect(builds.every((holder) => holder === null)).toBe(true); // none under the awaited claim
    expect(builds.length).toBeGreaterThan(0);
    expect(forkFx.calls).toHaveLength(1); // the fork imported the stretch
  });

  test("a conversation's own stretch never claims and never waits", async () => {
    const sessionId = "claims-own";
    const own = [msgEntry("p3", `own ${PAD}`, "user"), msgEntry("p4", `own ${PAD}`, "user")];
    const rig = await rigUp(`${sessionId}-main`, own, true);
    const release = familyClaimsFor(sessionId, "other").claim(["p3"]);
    const probe = familyClaimsFor(sessionId, "probe");
    let claimedDuringCall: string | null = "unset";
    const fx = makeRunner(
      [
        async (input, agentId) => {
          claimedDuringCall = probe.heldElsewhere(["p4"])?.key ?? null;
          return recordsIds(["p3"])(input, agentId);
        },
      ],
      true,
      "own",
    );
    await observeAs(rig, "main", sessionId, own, new Set(), fx, async () => new Map(), new AbortController().signal);
    release();
    expect(fx.calls).toHaveLength(1);
    expect(claimedDuringCall).toBeNull();
    expect(rangesOf(rig)).toEqual([["p3", "p4"]]);
  });
});
