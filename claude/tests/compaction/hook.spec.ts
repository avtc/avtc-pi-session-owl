// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionMessage } from "claude-code";
// The compaction takeover — the session.compact gate. Gate order: live
// pause predicate → enabled → cut at gate entry →
// acquireForCompaction → ensure-ready phases (Observer catch-up frontier→cut
// with mid-catch-up Builder folding, Builder fast-path intact, Selector when
// selected-root, enabled re-checked between phases) → render → snapshot
// persist BEFORE the answer → answer. Failure anywhere ⇒ {skip} + notify.
import { beforeEach, describe, expect, test } from "vitest";
import {
  consumePendingCompact,
  keepCompactNotes,
  peekPendingCompact,
  setPendingCompact,
} from "../../core/src/compaction/agent-compact-core.js";
import { DEFAULT_CONFIG, type SessionOwlConfig } from "../../core/src/config/schema.js";
import { clearDetailsCache } from "../../core/src/format/details.js";
import { cloneLedger, EMPTY_LEDGER } from "../../core/src/store/codecs.js";
import { getGraphStore, resetForNewSession } from "../../core/src/store/graph-store.js";
import { makeNode, nowStoredTimestamp } from "../../core/src/types.js";
import {
  type CompactionHookDeps,
  compactionCountOf,
  compactionTakeover,
  noteCompactionCount,
  observerCatchUpGap,
} from "../../host/compaction/hook.js";
import { _resetCoreInstances } from "../../host/core-instances.js";
import { ModelUnavailableError } from "../../host/runs/seams.js";
import { noteOwnSummary } from "../../host/storage/summary-identity.js";
import { _resetMeasureSnapshots, recordMeasure } from "../../host/triggers/context.js";
import { _resetRunLocks, acquireOrSkip, inFlight, type RunHandle } from "../../host/triggers/run-locks.js";

// --- fixtures ----------------------------------------------------------------

const PAD = "x".repeat(600);

function entry(id: string): SessionEntry {
  return {
    id,
    timestamp: `${id}-ts`,
    type: "message",
    message: { role: "user", content: `entry ${id} ${PAD}` },
  } as unknown as SessionEntry;
}

/** An assistant branch entry whose content holds a thinking block. */
function thinkingEntry(id: string, thinking: string): SessionEntry {
  return {
    id,
    timestamp: `${id}-ts`,
    type: "message",
    message: { role: "assistant", content: [{ type: "thinking", thinking }] },
  } as unknown as SessionEntry;
}

function message(text: string, over: Record<string, unknown> = {}): SessionMessage {
  return { role: "user", text, toolUses: [], ...over } as SessionMessage;
}

/** A valid store: one root node with its observation. */
function fakeStore() {
  const obs = {
    id: "o-1",
    parentNode: "n-1",
    summary: "the initial prompt observation",
    sourceEntryIds: ["e1"],
    importance: "med",
    createdAt: nowStoredTimestamp(),
    state: "active",
  };
  const node = makeNode({
    id: "n-1" as never,
    summary: "root",
    importance: "med",
    parentNode: null,
    state: "active",
    createdAt: nowStoredTimestamp(),
  });
  node.observationIds = ["o-1"];
  return {
    graph: { nodes: new Map([[node.id as string, node]]), observations: new Map([["o-1", obs]]) },
    selectedTree: null,
    usageLedger: cloneLedger(EMPTY_LEDGER),
    lastCompactionLedger: null,
    observerFrontier: null as string | null,
    resolveEntries: null,
  };
}

interface Harness {
  order: string[];
  deps: CompactionHookDeps;
  notifications: Array<{ message: string; level: string }>;
  logs: string[];
  notesSeen: (readonly { origin: "user" | "agent"; text: string }[] | null)[];
  branch: SessionEntry[];
  store: ReturnType<typeof fakeStore>;
  setSettings: (s: Partial<SessionOwlConfig>) => void;
}

function makeHarness(over: Partial<CompactionHookDeps> = {}): Harness {
  const order: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const logs: string[] = [];
  const notesSeen: (readonly { origin: "user" | "agent"; text: string }[] | null)[] = [];
  const branch = [entry("e1"), entry("e2"), entry("e3"), entry("e4")];
  const store = fakeStore();
  const settings = { ...DEFAULT_CONFIG, observerThresholdTokens: 60 } as SessionOwlConfig;
  const deps: CompactionHookDeps = {
    key: "sess-c",
    settings,
    getSettings: () => settings,
    isPaused: () => false,
    rewindCheck: async () => {},
    keepRecentTokens: 6, // drops the first two messages (each ~5 tokens) -> cut at the third, catch-up gap [second]
    keptTailAggregatedThinking: true,
    injectedSummaryRow: false,
    getBranch: () => branch,
    getLeafId: () => branch[branch.length - 1]?.id ?? null,
    getObserverFrontier: () => store.observerFrontier,
    pinCore: async () => {
      order.push("pin");
    },
    getGraphStore: () => store as never,
    runs: {
      runObserver: async (input) => {
        order.push(`observer:${input.unobserved.length}`);
        expect(inFlight("sess-c")).toBe(true); // the compaction lock is held through the phases
      },
      runBuilder: async (input) => {
        order.push(`builder:${input.scope?.firstKeptEntryId ?? "null"}`);
      },
      runSelector: async (input) => {
        order.push(`selector:${input.scope?.firstKeptEntryId ?? "null"}`);
        notesSeen.push(input.notes);
      },
    },
    persistSnapshot: async (details, compactionId) => {
      order.push(`persist:${compactionId}`);
      expect(details).toHaveProperty("nodes"); // the encoded details object
    },
    notify: (message2, level) => notifications.push({ message: message2, level }),
    log: (m) => logs.push(m),
    newCompactionId: () => "c-1",
    beginRunAnchor: () => null,
    endRunAnchor: () => {},
    ...over,
  };
  return {
    order,
    deps,
    notifications,
    logs,
    notesSeen,
    branch,
    store,
    setSettings: (s) => {
      Object.assign(settings, s); // deps.settings + getSettings share this object
    },
  };
}

function compactableMessages(): SessionMessage[] {
  return [
    message("old one — pad 1234"),
    message("old two — pad 1234"),
    message("recent three — pad"),
    message("recent four — pad"),
  ];
}
const EVENT = {
  trigger: "manual" as const,
  messages: compactableMessages(),
};

beforeEach(() => {
  _resetRunLocks();
  _resetMeasureSnapshots();
  _resetCoreInstances();
  resetForNewSession();
  clearDetailsCache();
});

// --- the gate ----------------------------------------------------------------

describe("compaction takeover — success path", () => {
  test("the run anchor is set before the phases and cleared on every gate exit", async () => {
    const anchorCalls: Array<string | null> = [];
    const h = makeHarness({
      beginRunAnchor: () => {
        anchorCalls.push("begin");
        return "row-before-compact";
      },
      endRunAnchor: () => anchorCalls.push("end"),
    });
    await compactionTakeover({ ...EVENT }, h.deps);
    expect(anchorCalls[0]).toBe("begin");
    expect(anchorCalls[anchorCalls.length - 1]).toBe("end");
    expect(h.logs.some((l) => l.includes("compaction run anchor: row-before-compact"))).toBe(true);
  });

  test("a gate that throws still clears the run anchor (the finally)", async () => {
    const anchorCalls: Array<string | null> = [];
    const h = makeHarness({
      beginRunAnchor: () => {
        anchorCalls.push("begin");
        return null;
      },
      endRunAnchor: () => anchorCalls.push("end"),
    });
    h.deps.runs.runObserver = async () => {
      throw new Error("phase exploded");
    };
    const outcome = await compactionTakeover({ ...EVENT }, h.deps);
    expect(outcome.kind).toBe("skip"); // the failure degraded to a skip, never a throw
    expect(anchorCalls[anchorCalls.length - 1]).toBe("end");
  });

  test("kept-tail thinking folds INTO the '# Memory' summary row (the only model-visible channel); the display echo shows the summary WITHOUT the section", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const branch = [...h.branch, thinkingEntry("e-t1", "the reasoning that must survive")];
    const deps = { ...h.deps, getBranch: () => branch };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    const messages = outcome.result.messages;
    // messages[0] = the summary user row: it carries the reasoning section
    const first = messages[0];
    expect(first?.role).toBe("user");
    expect(first?.text).toContain("## Reasoning from turns kept in conversation history");
    expect(first?.text).toContain("the reasoning that must survive");
    // NO trailing assistant row by default (the synthetic row is dead —
    // the engine never serves it)
    const last = messages[messages.length - 1];
    expect(last?.text.startsWith("Reasoning from")).toBe(false);

    // the display knob: the trailing row echoes the SUMMARY alone — the
    // reasoning section is agent-only (it rides the model-visible row)
    const echo = await compactionTakeover(EVENT, { ...deps, injectedSummaryRow: true });
    if (echo.kind !== "answer") return;
    const echoMessages = echo.result.messages;
    const echoLast = echoMessages[echoMessages.length - 1];
    expect(echoLast?.role).toBe("assistant");
    expect(echoLast?.text.startsWith("# Memory")).toBe(true);
    expect(echoLast?.text).not.toContain("Reasoning from turns kept in conversation history");
  });

  test("the knob off (or no thinking in the tail) appends nothing", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const branch = [...h.branch, thinkingEntry("e-t1", "the reasoning that must survive")];
    const off = await compactionTakeover(EVENT, {
      ...h.deps,
      getBranch: () => branch,
      keptTailAggregatedThinking: false,
    });
    expect(off.kind).toBe("answer");
    if (off.kind !== "answer") return;
    expect(off.result.messages[off.result.messages.length - 1]?.text.startsWith("Reasoning from earlier turns")).toBe(
      false,
    );
    // and with the knob on but no thinking entries in the branch: also nothing
    const plain = await compactionTakeover(EVENT, h.deps);
    expect(plain.kind).toBe("answer");
    if (plain.kind !== "answer") return;
    expect(
      plain.result.messages[plain.result.messages.length - 1]?.text.startsWith("Reasoning from earlier turns"),
    ).toBe(false);
  });

  test("takeover shape: summary message first (owl header verbatim), kept tail as received, snapshot persisted BEFORE the answer", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    const result = outcome.result;
    expect(result.messages[0]?.text.startsWith("# Memory")).toBe(true); // owl's own header — renderSummary verbatim
    expect(result.messages[0]?.handle).toBeUndefined();
    expect(result.messages[0]?.role).toBe("user");
    expect((result.messages.length ?? 0) > 1).toBe(true); // the kept tail rode along
    expect(result.tokensBefore).toBe(50_000); // the measure bracket
    expect(typeof result.tokensAfter).toBe("number");
    expect("usage" in result && result.usage !== undefined).toBe(false); // the engine's usage field stays absent
    // the full gate ran: pin → observer catch-up → builder → (selector only in selected-root) → persist
    expect(h.order.filter((e) => e.startsWith("observer")).length).toBe(1);
    expect(h.order.filter((e) => e.startsWith("builder:")).length).toBe(1);
    expect(h.order.filter((e) => e.startsWith("selector")).length).toBe(0); // observations-root default
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    expect(builderEntry).toBeDefined();
    expect(h.order.indexOf("persist:c-1")).toBeGreaterThan(h.order.indexOf(builderEntry as string)); // snapshot precedes the answer
    // no transcript notice row is written: the engine itself persists the
    // answer's summary message as a plain user row (resume reads that), and
    // the plugin-appended row rendered nowhere — dropped
    expect(h.order.includes("summary-row")).toBe(false);
    expect(h.notifications).toEqual([]);
    expect(inFlight("sess-c")).toBe(false); // released in finally
  });

  test("selected-root: the compaction's continue notes reach the Selector run", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    h.setSettings({ renderMode: "selected-root" });
    const outcome = await compactionTakeover({ ...EVENT, instructions: "focus on the parser work" }, h.deps);
    expect(outcome.kind).toBe("answer");
    expect(h.order.some((e) => e.startsWith("selector"))).toBe(true);
    expect(h.notesSeen).toEqual([[{ origin: "user", text: "focus on the parser work" }]]);
  });

  test("the answer outcome carries the cut anchor — the kept tail's first row id (the alignment exemption boundary)", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    // keepRecentTokens 6 drops the first two branch entries -> first kept =
    expect(outcome.cut).toBe("e3");
    // the diagnostic names the collection region + the branch size (the
    // empty-branch failure must be visible in the log)
    expect(h.logs.some((l) => l.includes("kept-tail thinking:") && l.includes("cut e3"))).toBe(true);
  });

  test("a skipped takeover never writes the summary row", async () => {
    const h = makeHarness();
    h.setSettings({ enabled: false });
    const outcome = await compactionTakeover(
      { trigger: "manual", messages: compactableMessages() },
      h.deps as unknown as CompactionHookDeps,
    );
    expect(outcome.kind).toBe("pass"); // disabled → the engine's own compaction
    expect(h.order.includes("summary-row")).toBe(false);
  });

  test("the cut rides the answer: the kept tail is the budget suffix (tool pairs whole)", async () => {
    const h = makeHarness();
    const call = {
      role: "assistant",
      text: "the call",
      toolUses: [{ tool_use_id: "t1", tool: "owl_recall", input: { query: "q" } }],
    } as unknown as SessionMessage;
    const resultMsg = {
      role: "user",
      text: "the result",
      toolUses: [],
      toolResults: [{ tool_use_id: "t1", text: "ok", isError: false }],
    } as unknown as SessionMessage;
    const messages = [message("ancient one"), message("ancient two"), call, resultMsg, message("newest")];
    const outcome = await compactionTakeover({ trigger: "auto", messages }, { ...h.deps, keepRecentTokens: 5 });
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    const texts = outcome.result.messages.map((m) => m.text);
    expect(texts).toContain("the call"); // the pair stayed whole
    expect(texts).toContain("the result");
    expect(texts).not.toContain("ancient one"); // the oldest dropped below the budget
  });
});

describe("compaction takeover — transparent paths", () => {
  test("paused (conflict self-restraint) ⇒ pass through — the live predicate gates at entry", async () => {
    const h = makeHarness({ isPaused: () => true });
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome).toEqual({ kind: "pass" });
    expect(h.order).toEqual([]); // nothing ran
  });

  test("disabled at entry ⇒ pass through (native compaction proceeds)", async () => {
    const h = makeHarness();
    h.setSettings({ enabled: false });
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome).toEqual({ kind: "pass" });
    expect(h.order).toEqual([]);
  });
});

describe("compaction takeover — the pre-gate rewind check", () => {
  test("the check runs before the gate reads the store (a rewind re-folds first)", async () => {
    const h = makeHarness();
    const seq: string[] = [];
    const deps = {
      ...h.deps,
      rewindCheck: async () => {
        seq.push("rewind-check");
      },
      runs: {
        ...h.deps.runs,
        runObserver: async (input: { unobserved: SessionEntry[] }) => {
          seq.push("observer");
          expect(input.unobserved.length).toBeGreaterThan(0);
        },
        runBuilder: async () => {
          seq.push("builder");
        },
        runSelector: async () => {
          seq.push("selector");
        },
      },
    };
    const outcome = await compactionTakeover({ ...EVENT, messages: compactableMessages() }, deps as never);
    expect(outcome.kind).toBe("answer");
    expect(seq[0]).toBe("rewind-check");
    expect(seq.indexOf("rewind-check")).toBeLessThan(seq.indexOf("observer"));
  });

  test("a failed check degrades to a log line — the compaction still answers", async () => {
    const h = makeHarness();
    const logs: string[] = [];
    const deps = {
      ...h.deps,
      log: (m: string) => logs.push(m),
      rewindCheck: async () => {
        throw new Error("api view unreadable");
      },
    };
    const outcome = await compactionTakeover({ ...EVENT, messages: compactableMessages() }, deps as never);
    expect(outcome.kind).toBe("answer");
    expect(logs.some((m) => m.includes("rewind check before compaction failed"))).toBe(true);
  });

  test("the disabled master switch skips the check entirely", async () => {
    const h = makeHarness();
    let ran = false;
    const deps = {
      ...h.deps,
      settings: { ...h.deps.settings, enabled: false },
      rewindCheck: async () => {
        ran = true;
      },
    };
    const outcome = await compactionTakeover({ ...EVENT, messages: compactableMessages() }, deps as never);
    expect(outcome.kind).toBe("pass");
    expect(ran).toBe(false);
  });
});

describe("compaction takeover — failure paths", () => {
  test("a stage failure ⇒ {skip} + notify, conversation untouched, lock released", async () => {
    const h = makeHarness();
    h.deps.runs.runObserver = async () => {
      throw new Error("observer exploded");
    };
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("skip");
    if (outcome.kind !== "skip") return;
    expect(outcome.result.skip).toContain("observer exploded");
    expect(h.notifications.length).toBe(1); // the user sees why
    expect(inFlight("sess-c")).toBe(false); // released — the next trigger retries
  });

  test("a conversation that fits the keep window is declined — {skip} 'nothing to compact', no stages run", async () => {
    const h = makeHarness();
    h.deps.keepRecentTokens = 1_000_000; // everything fits — the swallowed prefix is empty
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("skip");
    if (outcome.kind !== "skip") return;
    expect(outcome.result.skip).toBe("session-owl: nothing to compact (session too small)");
    expect(h.order).toEqual([]); // declined at gate entry — no lock, no stages
    expect(inFlight("sess-c")).toBe(false);
  });

  test("a prior owl summary row never rides the kept tail (exactly one '# Memory' row in the answer)", async () => {
    const h = makeHarness();
    const ownText =
      "# Memory\n\nYour session memory — the top level of a tree; each id opens deeper detail via owl_recall.";
    noteOwnSummary(h.store as never, ownText);
    const messages = [
      message("seed row — swallowed by the cut"),
      message("# Memory\n\nYour session memory — the top level of a tree; each id opens deeper detail via owl_recall."),
      message("kept question — pad"),
      message("kept answer — pad"),
    ];
    h.deps.keepRecentTokens = 12; // the tail keeps the prior summary row position — the filter must drop it
    const outcome = await compactionTakeover({ trigger: "manual", messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    const texts = outcome.result.messages.map((m) => m.text ?? "");
    expect(texts.filter((t) => t.startsWith("# Memory\n")).length).toBe(1); // the fresh summary only
    expect(texts.some((t) => t.includes("seed row"))).toBe(false); // swallowed
    expect(texts.some((t) => t.includes("kept question"))).toBe(true); // the tail rides
    expect(texts.some((t) => t.includes("kept answer"))).toBe(true);
  });

  test("a model-unavailable stage failure ⇒ {skip} with the fix-and-retry notice (no native fallback)", async () => {
    const h = makeHarness();
    h.deps.runs.runObserver = async () => {
      throw new ModelUnavailableError("api_error status 503");
    };
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("skip");
    if (outcome.kind !== "skip") return;
    expect(outcome.result.skip).toContain("model unavailable");
    expect(outcome.result.skip).toContain("api_error status 503");
    expect(outcome.result.skip).toContain("/compact again");
    expect(inFlight("sess-c")).toBe(false); // released — the next trigger retries
  });

  test("an invalid graph ⇒ {skip} + notify BEFORE persisting (the last-good snapshot stays authoritative)", async () => {
    const h = makeHarness();
    // detach the observation: assertGraphStructure throws at the encode gate
    h.store.graph.nodes.delete("n-1");
    const persisted: string[] = [];
    h.deps.persistSnapshot = async (_d, id) => {
      persisted.push(id);
    };
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("skip");
    expect(persisted).toEqual([]); // nothing poisoned the ledger
    expect(h.notifications.length).toBe(1);
  });

  test("a persist failure between render and answer ⇒ {skip} (crash window keeps the previous snapshot authoritative)", async () => {
    const h = makeHarness();
    h.deps.persistSnapshot = async () => {
      throw new Error("disk full");
    };
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("skip");
    expect(h.notifications.length).toBe(1);
    expect(inFlight("sess-c")).toBe(false);
  });
});

describe("compaction takeover — the budget-free wait seam (viaToolCall)", () => {
  test("with viaToolCall the ensure-ready phases run INSIDE the wrapper and the answer still builds", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const order: string[] = [];
    const deps = {
      ...h.deps,
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        order.push("wrap-open");
        const out = await work();
        order.push("wrap-close");
        return out;
      },
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome.kind).toBe("answer");
    // the phases (observer catch-up + builder) ran between the wrapper's
    // open and close — i.e. inside the $ call the wiring rides
    const open = order.indexOf("wrap-open");
    const close = order.indexOf("wrap-close");
    expect(open).toBeGreaterThanOrEqual(0);
    expect(close).toBeGreaterThan(open);
  });

  test("a wrapper resolving WITHOUT settling NEVER renders — skip with the notice (pi's degrade)", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const deps = {
      ...h.deps,
      // the guarded failure shape: the engine cut the dispatch, the wrapper returned
      // undefined, the gate fell through to render a summary from a graph
      // whose stages were still running
      viaToolCall: async <T>(_work: () => Promise<T>): Promise<T> => undefined as unknown as T,
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome.kind).toBe("skip");
    if (outcome.kind === "skip") {
      expect(JSON.stringify(outcome.result)).toContain("session-owl");
    }
  });

  test("a mid-phase disable inside the wrapper still PASSES through (native compaction)", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    let enabled = true;
    const deps = {
      ...h.deps,
      getSettings: () => ({ ...h.deps.getSettings(), enabled }),
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        enabled = false; // disabled while the $ call is in flight
        return work();
      },
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome).toEqual({ kind: "pass" });
  });
});

/** A background run holding the conversation's lock: on abort it unwinds
 *  after `unwindMs` (a stage finishing its in-flight call), then releases. */
function holdBackgroundRun(key: string, unwindMs: number): RunHandle {
  const handle = acquireOrSkip(key, "observe");
  if (handle === null) throw new Error("the lock was already held");
  handle.abortController.signal.addEventListener("abort", () => setTimeout(() => handle.release(), unwindMs), {
    once: true,
  });
  return handle;
}

describe("compaction takeover — the exclusive acquire (in-flight run + dispatch signal)", () => {
  test("an in-flight run is aborted and awaited INSIDE the budget-free wrapper, then the gate answers", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const background = holdBackgroundRun("sess-c", 20);
    const wraps: Array<{ inFlightAtOpen: boolean; inFlightAtClose: boolean }> = [];
    const deps = {
      ...h.deps,
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        const inFlightAtOpen = inFlight("sess-c");
        const out = await work();
        wraps.push({ inFlightAtOpen, inFlightAtClose: inFlight("sess-c") });
        return out;
      },
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome.kind).toBe("answer");
    expect(background.abortController.signal.aborted).toBe(true);
    // the first wrapped wait opened while the background run still held the
    // lock and closed once it released — the wait rode the $ call, never the
    // hook's own budget
    expect(wraps[0]).toEqual({ inFlightAtOpen: true, inFlightAtClose: false });
    expect(h.order).toContain("persist:c-1");
    expect(inFlight("sess-c")).toBe(false);
  });

  test("an idle lock acquires straight away — no extra wrapped wait", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    let wrapped = 0;
    const deps = {
      ...h.deps,
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        wrapped += 1;
        return work();
      },
    };
    expect((await compactionTakeover(EVENT, deps)).kind).toBe("answer");
    expect(wrapped).toBe(1); // only the ensure-ready phases
  });

  test("the dispatch aborts while the gate waits for the in-flight run: no stages, no snapshot, the lock ends idle", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const dispatch = new AbortController();
    holdBackgroundRun("sess-c", 20);
    const deps = {
      ...h.deps,
      dispatchSignal: dispatch.signal,
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        dispatch.abort(); // the engine stopped waiting mid-wait
        return work();
      },
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome).toEqual({ kind: "pass" });
    expect(h.order.filter((s) => s !== "pin")).toEqual([]); // no observer, builder, selector or persist
    expect(compactionCountOf(h.store as never)).toBe(0);
    expect(inFlight("sess-c")).toBe(false);
    expect(h.logs.some((l) => l.includes("dispatch was aborted before the gate acquired"))).toBe(true);
  });

  test("without the wrapper the inline wait still stands down when the dispatch aborted during it", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const dispatch = new AbortController();
    const background = holdBackgroundRun("sess-c", 20);
    background.abortController.signal.addEventListener("abort", () => dispatch.abort(), { once: true });
    const outcome = await compactionTakeover(EVENT, { ...h.deps, dispatchSignal: dispatch.signal });
    expect(outcome).toEqual({ kind: "pass" });
    expect(h.order.filter((s) => s !== "pin")).toEqual([]);
    expect(inFlight("sess-c")).toBe(false);
  });

  test("a dispatch abort after the acquire reaches the gate's own controller: cancel, no snapshot", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const dispatch = new AbortController();
    const seen: string[] = [];
    const h = makeHarness({
      runs: {
        runObserver: async (input) => {
          dispatch.abort(); // the user pressed Esc mid-catch-up
          seen.push(`observer-signal-aborted:${String(input.signal.aborted)}`);
        },
        runBuilder: async () => {
          seen.push("builder");
        },
        runSelector: async () => {},
      },
    });
    const outcome = await compactionTakeover(EVENT, { ...h.deps, dispatchSignal: dispatch.signal });
    // forwarded into the gate's controller: the phases stop at the next check
    expect(seen).toEqual(["observer-signal-aborted:true"]);
    expect(outcome.kind).toBe("skip");
    expect(h.notifications.map((n) => n.message)).toEqual(["session-owl compaction canceled: compaction aborted"]);
    expect(h.order).not.toContain("persist:c-1");
  });

  test("an abort landing after the ready phases settled still never persists a snapshot", async () => {
    recordMeasure("sess-c", { tokens: 50_000, window: 200_000 });
    const h = makeHarness();
    const dispatch = new AbortController();
    const deps = {
      ...h.deps,
      dispatchSignal: dispatch.signal,
      viaToolCall: async <T>(work: () => Promise<T>): Promise<T> => {
        const out = await work();
        dispatch.abort(); // the verdict is "ok", the render has not started
        return out;
      },
    };
    const outcome = await compactionTakeover(EVENT, deps);
    expect(outcome.kind).toBe("skip");
    expect(h.order).not.toContain("persist:c-1");
    expect(compactionCountOf(h.store as never)).toBe(0); // the counter never moved
    expect(h.store.lastCompactionLedger).toBeNull(); // the usage baseline never moved
  });
});

describe("compaction takeover — the entry-space cut alignment", () => {
  test("counts disagree (branch behind the transcript) ⇒ null cut ⇒ the WHOLE branch is the catch-up block", async () => {
    const h = makeHarness();
    h.branch.pop(); // 3 entries vs 4 messages — a shifted position must not be trusted
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome.kind).toBe("answer");
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    expect(builderEntry).toBe("builder:null"); // the null cut rides the scope
    const observerEntry = h.order.find((e) => e.startsWith("observer:"));
    // the whole branch was the gap block — the vendored frontier rule anchors
    // past the FIRST user message, so one entry of the 3-entry branch is the anchor
    expect(observerEntry).toBe(`observer:${h.branch.length - 1}`);
  });

  test("counts agree ⇒ the aligned entry id rides the scope", async () => {
    const h = makeHarness();
    await compactionTakeover(EVENT, h.deps);
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    expect(builderEntry).toBe("builder:e3"); // firstKeptIndex 2 -> the third message-bearing entry
  });

  test("steady state (a prior compaction rode the branch): the tail still aligns past the boundary", async () => {
    const h = makeHarness();
    // the branch: two originals, the compaction boundary, two new rows —
    // head extras (the originals the engine compacted away) must not shift
    // the tail correspondence
    h.branch.length = 0;
    h.branch.push(
      entry("e1"),
      entry("e2"),
      { id: "b1", type: "compaction", summary: "# Memory — summary row" } as never,
      entry("e3"),
      entry("e4"),
    );
    // the transcript: [summary, kept(two), new(two)] — the cut keeps the newest 3 (a non-summary tail)
    const messages = [
      message("# Memory — summary row"),
      message("kept one"),
      message("kept two"),
      message("new one"),
      message("new two"),
    ];
    h.deps.keepRecentTokens = 8; // the four 2-token rows sum to 8 — the summary (6) crosses and drops
    const outcome = await compactionTakeover({ trigger: "auto", messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    // kept1/kept2 are the pre-boundary originals (kept by the prior
    // compaction, still on the branch as the first two entries), new1/new2
    // are the last two — the tail correspondence maps the 4-message tail to
    // the 4 message-bearing entries exactly; nothing was dropped before
    // them, so the cut aligns at the FIRST branch entry
    expect(builderEntry).toBe("builder:e1");
  });

  test("the footer count is owl's own compaction generation (the noted counter), zero on a fresh store", async () => {
    const h = makeHarness();
    h.branch.length = 0;
    h.branch.push(
      entry("e1"),
      { id: "b1", type: "compaction", summary: "# Memory — one" } as never,
      { id: "b2", type: "compaction", summary: "# Memory — two" } as never,
      entry("e2"),
    );
    h.deps.keepRecentTokens = 2; // the first message stays swallowed — the render path runs the count
    const outcome = await compactionTakeover(
      { trigger: "auto", messages: [message("swallowed seed — pad"), message("only row")] },
      { ...h.deps, getBranch: () => h.branch },
    );
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    // the mirror rows (native or swept) never drive the count: owl cycles
    // only, and a store nothing was noted on counts from zero
    expect(outcome.result.messages[0]?.text).toContain("0 compactions");
  });

  test("the noted counter drives the footer and the persist writes count + 1 into the snapshot and the live store", async () => {
    const h = makeHarness();
    noteCompactionCount(h.store as never, 3); // the live snapshot restored 3 at the pin
    h.branch.length = 0;
    h.branch.push(entry("e1"), entry("e2")); // no compaction rows: the mirror is NOT the source
    h.deps.keepRecentTokens = 2;
    let persisted: { compactionsAfter?: unknown } | null = null;
    const outcome = await compactionTakeover(
      { trigger: "auto", messages: [message("swallowed seed — pad"), message("only row")] },
      {
        ...h.deps,
        getBranch: () => h.branch,
        persistSnapshot: async (details: unknown) => {
          persisted = details as { compactionsAfter?: unknown };
        },
      },
    );
    expect(outcome.kind).toBe("answer");
    if (outcome.kind !== "answer") return;
    // this compaction EXCLUDED at render; the snapshot it produces carries
    // the incremented generation, and the live store view is noted too (the
    // next compaction in the SAME process must see it without a reload)
    expect(outcome.result.messages[0]?.text).toContain("3 compactions");
    const snap = persisted as { compactionsAfter?: unknown } | null; // CFA keeps the closure-written value opaque
    expect(snap?.compactionsAfter).toBe(4);
    expect(compactionCountOf(h.store as never)).toBe(4);
  });

  test("the live two-row shape (boundary marker + summary) aligns exactly like the one-row model", async () => {
    const h = makeHarness();
    h.branch.length = 0;
    h.branch.push(
      entry("e1"),
      entry("e2"),
      { id: "b0", type: "compaction", summary: "" } as never, // the boundary marker — no text, never a summary
      { id: "b1", type: "compaction", summary: "# Memory — summary row" } as never,
      entry("e3"),
      entry("e4"),
    );
    const messages = [
      message("# Memory — summary row"),
      message("kept one"),
      message("kept two"),
      message("new one"),
      message("new two"),
    ];
    h.deps.keepRecentTokens = 8; // the four 2-token rows — the summary drops
    const outcome = await compactionTakeover({ trigger: "auto", messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    expect(builderEntry).toBe("builder:e1"); // the same alignment as the one-row model
  });

  test("a tail that includes the summary itself ⇒ null (no misaligned position)", async () => {
    const h = makeHarness();
    h.branch.length = 0;
    h.branch.push(
      entry("e1"),
      { id: "b1", type: "compaction", summary: "# Memory — one" } as never,
      { id: "b2", type: "compaction", summary: "# Memory — two" } as never,
      entry("e2"),
      entry("e3"),
    );
    const messages = [
      message("swallowed seed — pad"),
      message("# Memory — summary row"),
      message("kept one"),
      message("new one"),
    ];
    h.deps.keepRecentTokens = 10; // the tail keeps the summary row — two branch summaries make the position untrustworthy
    const outcome = await compactionTakeover({ trigger: "auto", messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    const builderEntry = h.order.find((e) => e.startsWith("builder:"));
    expect(builderEntry).toBe("builder:null"); // the summary-in-tail case distrusts
  });
});

describe("compaction takeover — mid-gate disable", () => {
  test("enabled re-checked between phases: disabled after the Observer ⇒ pass (native summary)", async () => {
    const h = makeHarness();
    let flip = false;
    h.deps.getSettings = () => {
      if (flip) return { ...(h.deps.settings as SessionOwlConfig), enabled: false };
      return h.deps.settings;
    };
    h.deps.runs.runObserver = async () => {
      flip = true; // the disable lands during the Observer
    };
    const outcome = await compactionTakeover(EVENT, h.deps);
    expect(outcome).toEqual({ kind: "pass" });
    expect(h.order.filter((e) => e.startsWith("builder")).length).toBe(0); // the remaining phases were skipped
  });
});

describe("compaction takeover — precompute (the ready-render branch)", () => {
  test("ready state (no backlog) ⇒ a pure render answer, ZERO stage runs, no persist", async () => {
    const h = makeHarness();
    h.store.observerFrontier = "e4"; // frontier at the tip ⇒ no unobserved backlog
    const outcome = await compactionTakeover({ trigger: "precompute", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    expect(
      h.order.filter((e) => e.startsWith("observer") || e.startsWith("builder") || e.startsWith("selector")),
    ).toEqual([]);
    expect(h.order.filter((e) => e.startsWith("persist"))).toEqual([]); // held results install at the real compaction
    if (outcome.kind !== "answer") return;
    expect(outcome.result.messages[0]?.text.startsWith("# Memory")).toBe(true);
  });

  test("no backlog but the root view over threshold ⇒ {skip} (not render-ready)", async () => {
    const h = makeHarness();
    h.store.observerFrontier = "e4"; // frontier at the tip ⇒ no backlog
    h.setSettings({ builderRootViewThreshold: 0 }); // any root view is over a zero threshold
    const outcome = await compactionTakeover({ trigger: "precompute", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("skip");
  });

  test("waiting continue notes ⇒ {skip}: a held render would install without them", async () => {
    const h = makeHarness();
    h.store.observerFrontier = "e4"; // otherwise render-ready
    keepCompactNotes("sess-c", "finish the parser");
    const outcome = await compactionTakeover({ trigger: "precompute", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("skip");
    expect(consumePendingCompact("sess-c")?.notes).toBe("finish the parser");
  });

  test("backlog present ⇒ {skip} — the real compaction runs the full gate", async () => {
    const h = makeHarness(); // frontier null ⇒ the whole branch is unobserved
    const outcome = await compactionTakeover({ trigger: "precompute", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("skip");
  });
});

describe("compaction takeover — scoping + instructions", () => {
  test("a subagent loop's key scopes the lock (the main conversation's lock stays free)", async () => {
    const h = makeHarness({ key: "sess-c|ag-7" });
    h.deps.runs.runObserver = async () => {
      expect(inFlight("sess-c|ag-7")).toBe(true);
      expect(inFlight("sess-c")).toBe(false); // the main conversation is NOT blocked
    };
    const outcome = await compactionTakeover({ trigger: "auto", agentId: "ag-7", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("answer");
  });

  test("typed /compact instructions render into the summary under the user label", async () => {
    const h = makeHarness();
    const outcome = await compactionTakeover(
      { trigger: "manual", instructions: "focus on the parser work", messages: EVENT.messages },
      h.deps,
    );
    expect(outcome.kind).toBe("answer");
    // the rendered takeover carries the instructions under the user label
    expect(JSON.stringify(outcome)).toContain("## Continue instructions from user");
    expect(JSON.stringify(outcome)).toContain("focus on the parser work");
  });

  test("an owl_compact fire (its notes as the instructions) renders them once, under the agent label", async () => {
    const h = makeHarness();
    setPendingCompact("sess-c", "finish the parser");
    const outcome = await compactionTakeover(
      { trigger: "plugin", instructions: "finish the parser", messages: EVENT.messages },
      h.deps,
    );
    expect(outcome.kind).toBe("answer");
    const rendered = JSON.stringify(outcome);
    expect(rendered).toContain("## Continue instructions you have sent before executing compaction");
    expect(rendered).not.toContain("## Continue instructions from user");
    expect(rendered.split("finish the parser").length - 1).toBe(1);
  });
});

describe("compaction takeover — a subagent's kept notes", () => {
  test("its automatic compaction carries them, however long ago they were left", async () => {
    const h = makeHarness({ key: "sess-c|ag-7" });
    h.deps.runs.runObserver = async () => {}; // the default one checks the main conversation's lock
    keepCompactNotes("sess-c|ag-7", "finish the parser");
    const kept = peekPendingCompact("sess-c|ag-7");
    if (kept !== null) kept.ts = Date.now() - 60 * 60 * 1000;
    const outcome = await compactionTakeover({ trigger: "auto", agentId: "ag-7", messages: EVENT.messages }, h.deps);
    expect(outcome.kind).toBe("answer");
    const rendered = JSON.stringify(outcome);
    expect(rendered).toContain("## Continue instructions you have sent before executing compaction");
    expect(rendered).toContain("finish the parser");
    expect(peekPendingCompact("sess-c|ag-7")).toBeNull();
  });
});

describe("compaction takeover — own-summary identity (exact-text matching)", () => {
  test("the kept tail drops a message whose EXACT text is a recorded own summary; a look-alike stays", async () => {
    const h = makeHarness();
    h.deps.keepRecentTokens = 12; // the tail keeps both summary-shaped rows (the two old rows fall to the cut)
    const ownText = "# Memory\nthe recorded render";
    noteOwnSummary(h.store as never, ownText);
    const messages = [
      message("old one — pad 1234"),
      message("old two — pad 1234"),
      message("# Memory\na look-alike that is not ours"),
      message(ownText),
    ];
    const deps = {
      ...h.deps,
      runs: {
        runObserver: async () => {},
        runBuilder: async () => {},
        runSelector: async () => {},
      },
    };
    const result = (await compactionTakeover({ ...EVENT, messages }, deps as never)) as {
      kind: string;
      result?: { messages?: Array<{ text?: string }> };
    };
    const tailTexts = (result.result?.messages ?? []).map((m) => String(m.text ?? ""));
    expect(tailTexts).toContain("# Memory\na look-alike that is not ours");
    expect(tailTexts).not.toContain(ownText);
  });

  test("the catch-up gap is bounded by the newest own-summary entry on the branch", async () => {
    const h = makeHarness();
    const ownText = "# Memory\nthe boundary render";
    noteOwnSummary(h.store as never, ownText);
    const summaryEntry = {
      id: "e0",
      timestamp: "e0-ts",
      type: "message",
      message: { role: "user", content: ownText },
    } as unknown as SessionEntry;
    h.deps.getBranch = () => [summaryEntry, ...h.branch];
    const seen: number[] = [];
    const deps = {
      ...h.deps,
      runs: {
        runObserver: async (input: { unobserved: SessionEntry[] }) => {
          seen.push(input.unobserved.length);
        },
        runBuilder: async () => {},
        runSelector: async () => {},
      },
    };
    await compactionTakeover({ ...EVENT, messages: compactableMessages() }, deps as never);
    // the gap starts strictly AFTER the own-summary row: the observed slice
    // never includes the summary row or anything before it
    expect(seen[0]).toBeLessThanOrEqual(h.branch.length);
  });
});

describe("observerCatchUpGap — the ceiling invariant (never past the live/rewound tip)", () => {
  function gapDeps(branch: SessionEntry[], frontier: string | null): CompactionHookDeps {
    return {
      key: "ceiling",
      settings: DEFAULT_CONFIG,
      getSettings: () => DEFAULT_CONFIG,
      isPaused: () => false,
      rewindCheck: async () => {},
      keepRecentTokens: 20000,
      keptTailAggregatedThinking: false,
      injectedSummaryRow: false,
      getBranch: () => branch,
      getObserverFrontier: () => frontier,
      getGraphStore: () => ({}) as never,
    } as unknown as CompactionHookDeps;
  }

  function row(id: string, text: string): SessionEntry {
    return { type: "message", id, message: { role: "user", content: text } } as unknown as SessionEntry;
  }

  test("a frontier riding the KEPT TAIL past a real cut keeps the gap empty (no observer call over kept rows)", () => {
    resetForNewSession();
    const branch = [
      row("u1", "swallowed one"),
      row("u2", "swallowed two"),
      row("cut-row", "the kept tail starts here"),
      row("k1", "kept one"),
      row("k2", "kept two"),
    ];
    // the frontier sits in the kept tail: everything the cut swallows is
    // already observed — the heal must not widen the gap past the cut
    const deps = {
      ...gapDeps(branch, "k1"),
      getObservationCoverages: () => [{ coversFromId: "u1", coversUpToId: "u2", sourceEntryIds: ["u1", "u2"] }],
    } as unknown as CompactionHookDeps;
    const gap = observerCatchUpGap(deps, "cut-row");
    expect(gap).toEqual([]);
  });

  test("a frontier stranded behind the block's floor back-fills the span after it (the catch-up heal)", () => {
    resetForNewSession();
    const summaryText = "# Memory \n catch-up heal";
    const store = getGraphStore();
    noteOwnSummary(store, summaryText);
    const branch = [
      row("u0", "the frontier era"),
      row("summary-1", summaryText),
      row("s1", "kept one"),
      row("s2", "kept two"),
      row("s3", "kept three"),
    ];
    const deps = {
      ...gapDeps(branch, "u0"),
      getGraphStore: () => store,
    } as unknown as CompactionHookDeps;
    const gap = observerCatchUpGap(deps, null);
    // the stuck span strictly after u0, the summary row skipped (condensed
    // history) — the observer never goes silent behind the floor
    expect(gap.map((e) => e.id)).toEqual(["s1", "s2", "s3"]);
  });

  test("a stale off-branch frontier yields an empty gap — never rows past the tip", () => {
    const branch = [row("u1", "first"), row("a1", "answer"), row("u2", "second")];
    // frontier id lives on a dead branch: nothing strictly-after it on the
    // served path, and nothing is invented past the tip
    const gap = observerCatchUpGap(gapDeps(branch, "dead-branch-id"), null);
    expect(gap).toEqual([]);
  });

  test("the gap is a slice of the served branch: bounded by the floor above and the tip below", () => {
    resetForNewSession();
    const summaryText = "# Memory\nceiling shape";
    const store = getGraphStore();
    noteOwnSummary(store, summaryText);
    const branch = [
      row("u1", "condensed"),
      row("summary-1", summaryText),
      row("u2", "after the boundary"),
      row("a2", "tail answer"),
    ];
    const deps = {
      ...gapDeps(branch, null),
      getGraphStore: () => store as never,
    } as unknown as CompactionHookDeps;
    const gap = observerCatchUpGap(deps, null);
    // strictly after the own summary, ending AT the tip — the last served
    // row is the ceiling, nothing beyond it can enter the scope. The first
    // user message after the boundary is the block's anchor (the initial
    // prompt of the reshaped conversation) and is never an observation
    // target, exactly like a fresh session's first prompt.
    expect(gap.map((e) => e.id)).toEqual(["a2"]);
  });
});

describe("observerCatchUpGap — the on-file summary floor (walk from the tip)", () => {
  function row(id: string, text: string): SessionEntry {
    return { type: "message", id, message: { role: "user", content: text } } as unknown as SessionEntry;
  }

  /** A branch compaction entry: the chrome row a compaction boundary
   *  groups into, carrying the rendered summary text. An owl-answered
   *  compaction opens with the rendered heading; a native engine summary
   *  never does. */
  function compactionRow(id: string, summary: string): SessionEntry {
    return {
      id,
      timestamp: `${id}-ts`,
      type: "compaction",
      summary,
      firstKeptEntryId: "",
      tokensBefore: 0,
    } as unknown as SessionEntry;
  }

  function depsWith(branch: SessionEntry[], frontier: string | null, store: unknown): CompactionHookDeps {
    return {
      key: "on-file-floor",
      settings: DEFAULT_CONFIG,
      getSettings: () => DEFAULT_CONFIG,
      isPaused: () => false,
      rewindCheck: async () => {},
      keepRecentTokens: 20000,
      keptTailAggregatedThinking: false,
      injectedSummaryRow: false,
      getBranch: () => branch,
      getObserverFrontier: () => frontier,
      getGraphStore: () => store as never,
      beginRunAnchor: () => null,
      endRunAnchor: () => {},
    } as unknown as CompactionHookDeps;
  }

  test("the newest on-file own summary bounds the walk: the condensed history below it never re-enters", () => {
    // the rewound-line shape: morning originals, an owl compaction, its dead
    // kept-tail originals, a second owl compaction, restore copies and
    // afternoon above it — the walk from the tip stops at the NEWEST own
    // summary on the chain
    const branch = [
      row("m1", "morning one"),
      row("m2", "morning two"),
      row("m3", "morning three"),
      compactionRow("own1", "# Memory\nthe first answered render"),
      row("t1", "kept-tail original one"),
      row("t2", "kept-tail original two"),
      compactionRow("own2", "# Memory\nthe second answered render"),
      row("c1", "restore copy one"),
      row("c2", "restore copy two"),
      row("a1", "afternoon one"),
    ];
    const deps = depsWith(branch, null, {});
    const gap = observerCatchUpGap(deps, null);
    // strictly after own2, minus the block's anchor (the first user
    // message of the reshaped conversation, never an observation target):
    // the morning, both summary rows and the dead tail originals are all
    // below the floor and never observed
    expect(gap.map((e) => e.id)).toEqual(["c2", "a1"]);
  });

  test("the cut still bounds the block above the floor", () => {
    const branch = [
      row("m1", "morning one"),
      compactionRow("own1", "# Memory\nthe first answered render"),
      row("c1", "restore copy one"),
      compactionRow("own2", "# Memory\nthe second answered render"),
      row("c2", "restore copy two"),
      row("a1", "afternoon one"),
      row("a2", "afternoon two"),
    ];
    const deps = depsWith(branch, null, {});
    // the last row sits past the cut: the block ends one short of it, the
    // floor still bounds below, and the block's anchor row is never an
    // observation target
    const gap = observerCatchUpGap(deps, "a2");
    expect(gap.map((e) => e.id)).toEqual(["a1"]);
  });

  test("a native engine summary is no floor: the material below it stays observable", () => {
    const branch = [
      row("m1", "morning one"),
      row("m2", "morning two"),
      compactionRow("native1", "The conversation so far: engine-shaped summary"),
      row("t1", "kept-tail original one"),
      row("c1", "restore copy one"),
    ];
    const deps = depsWith(branch, null, {});
    const gap = observerCatchUpGap(deps, null);
    // no own summary anywhere: the walk runs to the initial message — the
    // native row itself is chrome and never renders, the content around it
    // stays observable (the full-session re-observation native summaries
    // require)
    expect(gap.map((e) => e.id)).toEqual(["m2", "t1", "c1"]);
  });

  test("recorded and on-file witnesses combine — the newer position wins", () => {
    // the store recorded only the FIRST summary's text; the file carries
    // both rows — the newest on-file position bounds the scope
    resetForNewSession();
    const store = getGraphStore();
    noteOwnSummary(store, "# Memory\nthe first answered render");
    const branch = [
      row("m1", "morning one"),
      compactionRow("own1", "# Memory\nthe first answered render"),
      row("t1", "kept-tail original one"),
      compactionRow("own2", "# Memory\nthe second answered render"),
      row("c1", "restore copy one"),
    ];
    const deps = depsWith(branch, null, store);
    const gap = observerCatchUpGap(deps, null);
    expect(gap).toEqual([]);
  });

  test("no summary anywhere: the whole block stays the scope", () => {
    const branch = [row("u1", "first"), row("a1", "answer"), row("u2", "second")];
    const deps = depsWith(branch, null, {});
    const gap = observerCatchUpGap(deps, null);
    expect(gap.map((e) => e.id)).toEqual(["a1", "u2"]);
  });
});
