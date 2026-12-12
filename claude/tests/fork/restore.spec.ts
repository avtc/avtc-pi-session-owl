// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// A fork resumed after its handoff restores its base from its descriptor:
// the parent's served state cut with the descriptor's mark — from the
// parent's memory when its context is loaded, else from its directory (a
// parent fork's own base restored the same way, down to the main
// conversation). The restored base equals the one the detection cut. A
// missing ancestor leaves the fork its own state; while a base resolves the
// fork holds its initial-prompt capture and its triggers.
import { beforeEach, describe, expect, test } from "vitest";
import { O_INITIAL_PROMPT } from "../../core/src/types.js";
import { FORK_BASE_FILENAME, type ForkBase, partsDirOf } from "../../host/fork/base.js";
import {
  _resetForks,
  detectFork,
  forkBaseFor,
  forkPointsOf,
  forkStateOf,
  prefetchForkBase,
  releaseFork,
} from "../../host/fork/registry.js";
import { getBinding } from "../../host/runs/bind.js";
import * as hostState from "../../host/state.js";
import { getSessionStorage, peekSessionStorage } from "../../host/storage/session-storage.js";
import { createHarness } from "../helpers/harness.js";

const harness = createHarness();

beforeEach(async () => {
  await harness.load();
  harness.env.set("CLAUDE_CONFIG_DIR", "/cfg");
});

const spawnBlock = (id: string) => ({
  type: "tool_use",
  id,
  name: "Agent",
  input: { description: "probe", subagent_type: "fork", prompt: "look around" },
});

function row(uuid: string, type: "user" | "assistant", content: unknown[], door = "assistant") {
  return { uuid, door, origin: { kind: type === "user" ? "composer" : "model" }, message: { type, content } };
}

const text = (t: string) => [{ type: "text", text: t }];
const settle = () => new Promise((r) => setTimeout(r, 20));

function configDir(): string {
  const dir = hostState.getCachedConfigDir();
  if (dir === null) throw new Error("config dir resolved");
  return dir;
}

/** Main captures its initial prompt (its context loads at that pin), then
 *  works up to the spawning message; the fork's first two rows follow. */
async function forkFamily(sessionId: string, agentId: string): Promise<string> {
  await harness.dispatch("classic.SessionStart", { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl` });
  await harness.dispatch("session.append", row("p0", "user", text("Build the demo"), "prompt"));
  await harness.dispatch("turn.complete", { answer: "ok", isAborted: false });
  await harness.dispatch(
    "session.append",
    row("r0", "user", [{ type: "tool_result", tool_use_id: "t0", content: "ok" }], "tool-result"),
  );
  await harness.dispatch("session.append", row("a1", "assistant", [{ type: "thinking", thinking: "a" }]));
  await harness.dispatch("session.append", row("a2", "assistant", [spawnBlock(`toolu_${agentId}`)]));
  harness.setAgentRoster([{ id: agentId, type: "fork" }]);
  await harness.dispatch("session.append", {
    ...row(`${agentId}-1`, "assistant", [spawnBlock(`toolu_${agentId}`)]),
    agentId,
  });
  await harness.dispatch("session.append", {
    ...row(`${agentId}-2`, "user", text("Your directive: look around"), "prompt"),
    agentId,
  });
  await settle(); // a later cut and the descriptor write run behind the row
  return hostState.conversationKey(sessionId, agentId);
}

async function handoff(sessionId: string, agentId: string): Promise<void> {
  await harness.dispatch("classic.SubagentStop", {
    session_id: sessionId,
    agent_id: agentId,
    agent_transcript_path: `/t/${sessionId}/subagents/agent-${agentId}.jsonl`,
    agent_type: "fork",
    stop_hook_active: false,
  });
  await settle(); // the eviction runs behind the loop's run lock
}

function readyBase(key: string): ForkBase {
  const state = forkStateOf(key);
  if (state?.status !== "ready") throw new Error(`ready expected for ${key}, got ${state?.status}`);
  return state.base;
}

/** What a base serves: its rows, its records (each with the directory its
 *  parts resolve from), the arrival order through the fork point its
 *  records are placed by, its mark and its identity. */
function served(base: ForkBase | null) {
  if (base === null) return null;
  const point = base.arrival.indexOf(base.parentLastUuid);
  return {
    parentKey: base.parentKey,
    parentLastUuid: base.parentLastUuid,
    parentDir: base.parentDir,
    createdAt: base.createdAt,
    hw: base.hw,
    rows: base.rows.map((r) => r.uuid),
    records: base.records.map((r) => `${r.producerId}:${r.seq}@${partsDirOf(base, r)}`).sort(),
    arrival: point < 0 ? base.arrival : base.arrival.slice(0, point + 1),
  };
}

function filesOf(key: string): ReturnType<typeof getSessionStorage> {
  const [sessionId, agentId] = key.split("|");
  return getSessionStorage(key, sessionId ?? "", agentId ?? null);
}

async function dirText(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const p of harness.fsPaths().filter((path) => path.startsWith(`${dir}/`))) {
    parts.push((await harness.fsRead(p)) ?? "");
  }
  return parts.join("\n");
}

describe("fork restore — a resumed fork's base from its descriptor", () => {
  test("the parent's context loaded: restored from its memory, the base the detection cut", async () => {
    const key = await forkFamily("sess-r1", "fr");
    const detected = served(readyBase(key));
    expect(detected?.arrival).toEqual(["p0", "r0"]); // main's arrival through the point places the base's records
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fr" });
    await handoff("sess-r1", "fr");
    expect(forkStateOf(key)).toBeUndefined();
    const restored = await forkBaseFor(key, filesOf(key));
    expect(served(restored)).toEqual(detected);
    expect(forkStateOf(key)).toMatchObject({ status: "ready", toolUseId: null, point: { basis: "descriptor" } });
  });

  test("a restored fork's point is known to its session again (an empty registry after a restart)", async () => {
    const key = await forkFamily("sess-r7", "fp");
    const point = readyBase(key).parentLastUuid;
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fp" });
    await handoff("sess-r7", "fp");
    _resetForks();
    expect(forkPointsOf("sess-r7").size).toBe(0);
    await forkBaseFor(key, filesOf(key));
    expect([...forkPointsOf("sess-r7")]).toEqual([point]);
  });

  test("the parent's context not loaded: restored from its directory (with its unflushed rows), the same base", async () => {
    const key = await forkFamily("sess-r2", "fs");
    const detected = served(readyBase(key));
    expect(detected?.arrival).toEqual(["p0", "r0"]);
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fs" });
    await handoff("sess-r2", "fs");
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-r2", null));
    if (mainStorage === undefined) throw new Error("main storage resident");
    mainStorage.sharedPrepared = null; // main's context re-prepares
    const restored = await forkBaseFor(key, filesOf(key));
    expect(served(restored)).toEqual(detected);
  });

  test("a fork of a fork restores through its parent fork's descriptor down to main", async () => {
    const forkA = await forkFamily("sess-r3", "fa");
    // fork A works, writes a record of its own, then spawns fork B mid-loop
    await harness.dispatch("session.append", {
      ...row("fa-3", "assistant", [{ type: "thinking", thinking: "plan" }]),
      agentId: "fa",
    });
    await harness.dispatch("session.append", { ...row("fa-4", "assistant", [spawnBlock("toolu_fb")]), agentId: "fa" });
    const storageA = peekSessionStorage(forkA);
    if (storageA === undefined) throw new Error("fork A storage resident");
    storageA.ledger.append("graph_delta", { n: "a-own" }, "fa-2");
    await storageA.ledger.flush();
    harness.setAgentRoster([
      { id: "fa", type: "fork" },
      { id: "fb", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fb-1", "assistant", [spawnBlock("toolu_fb")]), agentId: "fb" });
    await settle();
    const forkB = hostState.conversationKey("sess-r3", "fb");
    const baseB = readyBase(forkB);
    expect(baseB.parentKey).toBe(forkA);
    expect(baseB.rows.map((r) => r.uuid)).toEqual(["p0", "r0", "fa-1", "fa-2"]);
    expect(baseB.records.map((r) => (r.payload as { n?: string } | null)?.n)).toContain("a-own");
    const detected = served(baseB);

    // both loops end and hand off: neither is resident any more
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fb" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fa" });
    await handoff("sess-r3", "fb");
    await handoff("sess-r3", "fa");
    expect(peekSessionStorage(forkA)).toBeUndefined();

    _resetForks(); // as after a restart: no fork point is known
    const restored = await forkBaseFor(forkB, filesOf(forkB));
    expect(served(restored)).toEqual(detected);
    expect(forkStateOf(forkA)).toBeUndefined(); // an ancestor's restore holds no state of its own …
    // … but the family learns every fork point up the chain
    expect([...forkPointsOf("sess-r3")].sort()).toEqual(["fa-2", "r0"]);
  });

  test("a parent fork in a later turn (its storage re-created, its context not loaded): the base keeps its earlier turns", async () => {
    const forkC = await forkFamily("sess-r12", "fc");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fc" }); // fc's storage goes
    // fc's next turn: its prompt, then its spawn of fork fd — nothing loads fc's context first
    await harness.dispatch("session.append", { ...row("fc-3", "user", text("one more"), "prompt"), agentId: "fc" });
    await harness.dispatch("session.append", { ...row("fc-4", "assistant", [spawnBlock("toolu_fd")]), agentId: "fc" });
    expect(peekSessionStorage(forkC)?.sharedPrepared ?? null).toBeNull();
    harness.setAgentRoster([
      { id: "fc", type: "fork" },
      { id: "fd", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fd-1", "assistant", [spawnBlock("toolu_fd")]), agentId: "fd" });
    await settle();
    const forkD = hostState.conversationKey("sess-r12", "fd");
    const baseD = readyBase(forkD);
    expect(baseD.rows.map((r) => r.uuid)).toEqual(["p0", "r0", "fc-1", "fc-2", "fc-3"]);
    // the base the detection cut is the one a restore rebuilds
    const detected = served(baseD);
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fd" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fc" });
    await handoff("sess-r12", "fd");
    await handoff("sess-r12", "fc");
    expect(served(await forkBaseFor(forkD, filesOf(forkD)))).toEqual(detected);
  });

  test("a parent fork the registry holds no answer for has its own base resolved before a grandchild's cut", async () => {
    const forkP = await forkFamily("sess-r17", "fp");
    await harness.dispatch("session.append", { ...row("fp-3", "assistant", [spawnBlock("toolu_fg")]), agentId: "fp" });
    releaseFork(forkP); // as after a failed restore of it: no entry, no "no fork" answer
    harness.setAgentRoster([
      { id: "fp", type: "fork" },
      { id: "fg", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fg-1", "assistant", [spawnBlock("toolu_fg")]), agentId: "fg" });
    await settle();
    const baseG = readyBase(hostState.conversationKey("sess-r17", "fg"));
    expect(baseG.rows.map((r) => r.uuid)).toEqual(["p0", "r0", "fp-1", "fp-2"]);
    expect(baseG.records.some((r) => JSON.stringify(r.payload).includes("Build the demo"))).toBe(true);
  });

  test("a later cut that ends with no base takes the parent rows it placed back out of the fork's mirror", async () => {
    const forkP = await forkFamily("sess-r20", "fn");
    await harness.dispatch("session.append", { ...row("fn-3", "assistant", [spawnBlock("toolu_fm")]), agentId: "fn" });
    releaseFork(forkP); // the registry holds no answer for the parent: the cut reads its base later
    harness.fsRefuse(`${hostState.sessionDirPath(configDir(), "sess-r20", "fn")}/${FORK_BASE_FILENAME}`);
    harness.setAgentRoster([
      { id: "fn", type: "fork" },
      { id: "fm", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fm-1", "assistant", [spawnBlock("toolu_fm")]), agentId: "fm" });
    await settle();
    harness.fsRefuse(null);
    const keyM = hostState.conversationKey("sess-r20", "fm");
    expect(forkStateOf(keyM)).toMatchObject({ status: "unavailable" });
    const mirror = peekSessionStorage(keyM)?.mirror;
    expect(mirror?.rowByUuid("p0")).toBeUndefined(); // the parent's rows are gone again
    expect(mirror?.rowByUuid("fn-2")).toBeUndefined();
    expect(mirror?.rowByUuid("fm-1")).toBeDefined(); // the fork's own row stays
  });

  test("a fork whose base was unavailable, opening a later turn with its own spawn, gets no base mid-life", async () => {
    const forkP = await forkFamily("sess-r23", "fo");
    await harness.dispatch("session.append", { ...row("fo-3", "assistant", [spawnBlock("toolu_fl")]), agentId: "fo" });
    releaseFork(forkP);
    harness.fsRefuse(`${hostState.sessionDirPath(configDir(), "sess-r23", "fo")}/${FORK_BASE_FILENAME}`);
    harness.setAgentRoster([
      { id: "fo", type: "fork" },
      { id: "fl", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("fl-1", "assistant", [spawnBlock("toolu_fl")]), agentId: "fl" });
    await settle();
    harness.fsRefuse(null);
    const keyL = hostState.conversationKey("sess-r23", "fl");
    expect(forkStateOf(keyL)).toMatchObject({ status: "unavailable" });
    // the fork works a turn on its own state, hands off, and its transcript
    // opens with its reference
    await harness.dispatch("session.append", { ...row("fl-2", "user", text("go on"), "prompt"), agentId: "fl" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fl" });
    await handoff("sess-r23", "fl");
    await harness.fsWrite(
      "/t/sess-r23/subagents/agent-fl.jsonl",
      `${JSON.stringify({ type: "fork-context-ref", parentSessionId: "sess-r23", parentLastUuid: "fo-2" })}\n`,
    );
    // its next turn opens with its own spawn of a fork
    await harness.dispatch("session.append", { ...row("fl-3", "assistant", [spawnBlock("toolu_fz9")]), agentId: "fl" });
    await settle();
    expect(forkStateOf(keyL)?.status).not.toBe("ready");
    expect(
      await harness.fsRead(`${hostState.sessionDirPath(configDir(), "sess-r23", "fl")}/${FORK_BASE_FILENAME}`),
    ).toBeUndefined();
  });

  test("a grandchild detected while its parent fork's base is still PENDING waits for it and gets the whole base", async () => {
    const forkP = await forkFamily("sess-r24", "fh2");
    await harness.dispatch("session.append", {
      ...row("fh2-3", "assistant", [spawnBlock("toolu_gq")]),
      agentId: "fh2",
    });
    releaseFork(forkP);
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-r24", null));
    if (mainStorage === undefined) throw new Error("main storage resident");
    mainStorage.sharedPrepared = null; // the parent's restore reads main's directory
    // the parent's base is being restored (PENDING) while its read of main's directory is held
    const mainDir = hostState.sessionDirPath(configDir(), "sess-r24", null);
    let releaseRead: () => void = () => {};
    let armed = true;
    const heldFiles = filesWith(forkP, (path, read) => {
      if (!armed || !path.startsWith(`${mainDir}/`)) return read();
      armed = false;
      return new Promise<string>((resolve, reject) => {
        releaseRead = () => void read().then(resolve, reject);
      });
    });
    const held = { files: heldFiles, release: () => releaseRead() };
    const resolvingP = forkBaseFor(forkP, held.files);
    await settle();
    expect(forkStateOf(forkP)?.status).toBe("pending");
    harness.setAgentRoster([
      { id: "fh2", type: "fork" },
      { id: "gq", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("gq-1", "assistant", [spawnBlock("toolu_gq")]), agentId: "gq" });
    await settle();
    const keyG = hostState.conversationKey("sess-r24", "gq");
    expect(forkStateOf(keyG)?.status).toBe("pending"); // it waits for the parent
    held.release();
    await resolvingP;
    await settle();
    const baseG = readyBase(keyG);
    expect(baseG.rows.map((r) => r.uuid)).toEqual(["p0", "r0", "fh2-1", "fh2-2"]);
    expect(baseG.records.some((r) => JSON.stringify(r.payload).includes("Build the demo"))).toBe(true);
  });

  test("a fork released while its base is still cut takes the parent rows it placed back out of its mirror", async () => {
    const forkP = await forkFamily("sess-r25", "fs2");
    await harness.dispatch("session.append", {
      ...row("fs2-3", "assistant", [spawnBlock("toolu_gs")]),
      agentId: "fs2",
    });
    releaseFork(forkP); // the cut reads the parent's base later …
    const letGo = harness.fsHoldRead(
      `${hostState.sessionDirPath(configDir(), "sess-r25", "fs2")}/${FORK_BASE_FILENAME}`,
    );
    try {
      harness.setAgentRoster([
        { id: "fs2", type: "fork" },
        { id: "gs", type: "fork" },
      ]);
      await harness.dispatch("session.append", {
        ...row("gs-1", "assistant", [spawnBlock("toolu_gs")]),
        agentId: "gs",
      });
      await settle();
      const keyG = hostState.conversationKey("sess-r25", "gs");
      const mirror = peekSessionStorage(keyG)?.mirror;
      expect(forkStateOf(keyG)?.status).toBe("pending"); // … and that read is held
      expect(mirror?.rowByUuid("p0")).toBeDefined(); // the parent rows placed ahead
      releaseFork(keyG); // the fork hands off mid-turn
      expect(mirror?.rowByUuid("p0")).toBeUndefined();
      expect(mirror?.rowByUuid("gs-1")).toBeDefined();
    } finally {
      letGo();
    }
  });

  test("a descriptor chain that loops back to itself restores no base — it never spins", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-r26", transcript_path: "/t/sess-r26.jsonl" });
    const descriptor = (parentAgentId: string) =>
      `${JSON.stringify({ v: 1, parentSessionId: "sess-r26", parentAgentId, parentLastUuid: "x1", hw: {}, createdAt: 1 })}\n`;
    // loop X's descriptor names loop Y as its parent, and Y's names X
    await harness.fsWrite(
      `${hostState.sessionDirPath(configDir(), "sess-r26", "lx")}/${FORK_BASE_FILENAME}`,
      descriptor("ly"),
    );
    await harness.fsWrite(
      `${hostState.sessionDirPath(configDir(), "sess-r26", "ly")}/${FORK_BASE_FILENAME}`,
      descriptor("lx"),
    );
    const keyX = hostState.conversationKey("sess-r26", "lx");
    expect(await forkBaseFor(keyX, filesOf(keyX))).toBeNull();
    expect(forkStateOf(keyX)).toMatchObject({ status: "unavailable" });
  });

  test("a parent directory read that misses the fork point (a rewrite under it) is taken once more", async () => {
    const forkA = await forkFamily("sess-r13", "ga");
    await harness.dispatch("session.append", { ...row("ga-3", "assistant", [spawnBlock("toolu_gb")]), agentId: "ga" });
    harness.setAgentRoster([
      { id: "ga", type: "fork" },
      { id: "gb", type: "fork" },
    ]);
    await harness.dispatch("session.append", { ...row("gb-1", "assistant", [spawnBlock("toolu_gb")]), agentId: "gb" });
    await settle();
    const forkB = hostState.conversationKey("sess-r13", "gb");
    const detected = served(readyBase(forkB));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "gb" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "ga" });
    await handoff("sess-r13", "gb");
    await handoff("sess-r13", "ga");
    expect(peekSessionStorage(forkA)).toBeUndefined();
    // the first listing of fork A's directory comes back empty
    const dirA = hostState.sessionDirPath(configDir(), "sess-r13", "ga");
    let listed = false;
    const racing = filesWith(
      forkB,
      (_path, read) => read(),
      () => false,
      async (path, list) => {
        if (path !== dirA || listed) return await list();
        listed = true;
        return [];
      },
    );
    expect(served(await forkBaseFor(forkB, racing))).toEqual(detected);
    expect(listed).toBe(true);
  });

  test("an ancestor gone: the base is unavailable and the fork serves its own state", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-r4", transcript_path: "/t/sess-r4.jsonl" });
    const key = hostState.conversationKey("sess-r4", "fg");
    const forkDir = hostState.sessionDirPath(configDir(), "sess-r4", "fg");
    await harness.fsWrite(
      `${forkDir}/${FORK_BASE_FILENAME}`,
      JSON.stringify({
        v: 1,
        parentSessionId: "sess-r4",
        parentAgentId: "ghost",
        parentLastUuid: "x1",
        hw: {},
        createdAt: 1,
      }),
    );
    expect(await forkBaseFor(key, filesOf(key))).toBeNull();
    expect(forkStateOf(key)).toMatchObject({ status: "unavailable" });
  });

  test("a loop without a descriptor is remembered as no fork until its handoff", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-r5", transcript_path: "/t/sess-r5.jsonl" });
    const key = hostState.conversationKey("sess-r5", "plain");
    expect(await forkBaseFor(key, filesOf(key))).toBeNull();
    expect(forkStateOf(key)).toBeUndefined();
    // a descriptor appearing later is not read again until the handoff
    const forkDir = hostState.sessionDirPath(configDir(), "sess-r5", "plain");
    await harness.fsWrite(
      `${forkDir}/${FORK_BASE_FILENAME}`,
      JSON.stringify({
        v: 1,
        parentSessionId: "sess-r5",
        parentAgentId: null,
        parentLastUuid: "x1",
        hw: {},
        createdAt: 1,
      }),
    );
    expect(await forkBaseFor(key, filesOf(key))).toBeNull();
    expect(forkStateOf(key)).toBeUndefined();
    releaseFork(key);
    expect(await forkBaseFor(key, filesOf(key))).toBeNull(); // read now: main serves no row x1
    expect(forkStateOf(key)).toMatchObject({ status: "unavailable" });
  });
});

/** The loop's store files with reads of one path failing (or held until
 *  released) — the other calls pass through. */
function filesWith(
  key: string,
  readOf: (path: string, read: () => Promise<string>) => Promise<string>,
  presentAlso: (path: string) => boolean = () => false,
  listOf: (path: string, list: () => Promise<string[]>) => Promise<string[]> = (_path, list) => list(),
): ReturnType<typeof getSessionStorage> {
  const files = filesOf(key);
  const fs = files.fs;
  return {
    ...files,
    fs: {
      readText: (path: string) => readOf(path, () => fs.readText(path)),
      writeText: (path: string, value: string) => fs.writeText(path, value),
      listDir: (path: string) => listOf(path, () => fs.listDir(path)),
      stat: async (path: string) => (presentAlso(path) ? { size: 1 } : await fs.stat(path)),
    },
  };
}

describe("fork restore — a release or a failed read never answers a fork as baseless", () => {
  /** Files whose FIRST read under `dir` is held until `release()`. */
  function holdingFirstReadUnder(key: string, dir: string) {
    let release: (() => void) | null = null;
    let armed = true;
    const files = filesWith(key, (path, read) => {
      if (!armed || !path.startsWith(`${dir}/`)) return read();
      armed = false;
      return new Promise<string>((resolve, reject) => {
        release = () => void read().then(resolve, reject);
      });
    });
    return {
      files,
      release: () => (release as (() => void) | null)?.(),
    };
  }

  test("a release while the parent's state is read: the waiting resolution restores afresh and gets the base", async () => {
    const key = await forkFamily("sess-r8", "fw");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fw" });
    await handoff("sess-r8", "fw");
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-r8", null));
    if (mainStorage === undefined) throw new Error("main storage resident");
    mainStorage.sharedPrepared = null; // the restore reads main's directory
    const held = holdingFirstReadUnder(key, hostState.sessionDirPath(configDir(), "sess-r8", null));
    const resolving = forkBaseFor(key, held.files);
    await settle();
    expect(forkStateOf(key)?.status).toBe("pending");
    releaseFork(key); // the handoff lands while the parent's directory is read
    held.release();
    expect(served(await resolving)).toEqual(detected);
  });

  test("a prefetch the loop's handoff overtakes leaves no entry behind", async () => {
    const key = await forkFamily("sess-r9", "fx");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fx" });
    await handoff("sess-r9", "fx");
    const held = holdingFirstReadUnder(key, filesOf(key).dir);
    prefetchForkBase(key, held.files); // the resumed loop's first row
    await settle();
    releaseFork(key); // the loop hands off while its descriptor is read
    held.release();
    await settle();
    expect(forkStateOf(key)).toBeUndefined();
  });

  test("a restore in flight when the loop's spawn row arrives again settles with the base — it never waits on itself", async () => {
    const key = await forkFamily("sess-r18", "fh");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fh" });
    await handoff("sess-r18", "fh");
    const dir = filesOf(key).dir;
    const pinRead = holdingFirstReadUnder(key, dir); // a pin's restore reads the descriptor
    const resolving = forkBaseFor(key, pinRead.files);
    await settle();
    const rowRead = holdingFirstReadUnder(key, dir); // the detection's look for one
    const detecting = detectFork(key, "toolu_fh", {
      candidates: () => [],
      transcriptPath: null,
      readText: () => Promise.reject(new Error("absent")),
      after: (_ms, fn) => fn(),
      cutBase: () => ({ kind: "none", reason: "unused" }),
      persist: () => Promise.resolve(),
      files: rowRead.files,
    });
    await settle();
    pinRead.release(); // the restore finds the detection's PENDING entry
    await settle();
    rowRead.release(); // the detection finds the descriptor
    expect(served(await resolving)).toEqual(detected);
    await detecting;
    expect(forkStateOf(key)).toMatchObject({ status: "ready", point: { basis: "descriptor" } });
  });

  test("a known fork's slow restore holds its spawn row only for a bounded wait; the loop's loads still get the base", async () => {
    const key = await forkFamily("sess-r19", "fi");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fi" });
    await handoff("sess-r19", "fi");
    // the detection's look passes; the restore's own read of the descriptor is held
    let reads = 0;
    let release: () => void = () => {};
    const files = filesWith(key, (path, read) => {
      if (!path.endsWith(FORK_BASE_FILENAME)) return read();
      reads += 1;
      if (reads !== 2) return read();
      return new Promise<string>((resolve, reject) => {
        release = () => void read().then(resolve, reject);
      });
    });
    let waited: (() => void) | null = null;
    const detecting = detectFork(key, "toolu_fi", {
      candidates: () => [],
      transcriptPath: null,
      readText: () => Promise.reject(new Error("absent")),
      after: (_ms, fn) => {
        waited = fn;
      },
      cutBase: () => ({ kind: "none", reason: "unused" }),
      persist: () => Promise.resolve(),
      files,
    });
    await settle();
    expect(waited).not.toBeNull();
    (waited as unknown as () => void)(); // the wait runs out
    await detecting;
    expect(forkStateOf(key)?.status).not.toBe("ready"); // the restore goes on behind the row
    release();
    expect(served(await forkBaseFor(key, filesOf(key)))).toEqual(detected);
  });

  test("a failed descriptor read rejects and remembers nothing: the next resolution restores", async () => {
    const key = await forkFamily("sess-r10", "fy");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fy" });
    await handoff("sess-r10", "fy");
    const failing = filesWith(key, (path, read) =>
      path.endsWith(FORK_BASE_FILENAME) ? Promise.reject(new Error("EBUSY")) : read(),
    );
    await expect(forkBaseFor(key, failing)).rejects.toThrow("EBUSY");
    expect(forkStateOf(key)).toBeUndefined();
    expect(served(await forkBaseFor(key, filesOf(key)))).toEqual(detected);
  });

  test("a descriptor whose stat fails is still read: a failed stat is no proof the file is absent", async () => {
    const key = await forkFamily("sess-r14", "fv");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fv" });
    await handoff("sess-r14", "fv");
    const files = filesOf(key);
    const fs = files.fs;
    // the storage adapter answers a failed stat (EBUSY, EPERM) as no file
    const statBlind = {
      ...files,
      fs: {
        readText: (path: string) => fs.readText(path),
        writeText: (path: string, value: string) => fs.writeText(path, value),
        listDir: (path: string) => fs.listDir(path),
        stat: async (path: string) => (path.endsWith(FORK_BASE_FILENAME) ? null : await fs.stat(path)),
      },
    };
    expect(served(await forkBaseFor(key, statBlind))).toEqual(detected);
    expect(forkStateOf(key)).toMatchObject({ status: "ready", point: { basis: "descriptor" } });
  });

  test("a failed read of the parent's state rejects and leaves no answer: the next resolution restores", async () => {
    const key = await forkFamily("sess-r11", "fz");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fz" });
    await handoff("sess-r11", "fz");
    const mainStorage = peekSessionStorage(hostState.conversationKey("sess-r11", null));
    if (mainStorage === undefined) throw new Error("main storage resident");
    mainStorage.sharedPrepared = null; // the restore reads main's directory
    // the parent's own descriptor is present but unreadable
    const mainDescriptor = `${hostState.sessionDirPath(configDir(), "sess-r11", null)}/${FORK_BASE_FILENAME}`;
    const failing = filesWith(
      key,
      (path, read) => (path === mainDescriptor ? Promise.reject(new Error("EIO")) : read()),
      (path) => path === mainDescriptor,
    );
    await expect(forkBaseFor(key, failing)).rejects.toThrow("EIO");
    expect(forkStateOf(key)).toBeUndefined();
    expect(served(await forkBaseFor(key, filesOf(key)))).toEqual(detected);
  });
});

describe("fork restore — through the register handlers", () => {
  test("a resumed fork's turn serves the parent's initial prompt and records none of its own", async () => {
    const key = await forkFamily("sess-r6", "fe");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fe" });
    await handoff("sess-r6", "fe");
    // the resume: the fork's next prompt arrives, then a model step
    await harness.dispatch("session.append", {
      ...row("fe-3", "user", text("and one more thing"), "prompt"),
      agentId: "fe",
    });
    await harness.dispatch("session.append", { ...row("fe-4", "assistant", text("on it")), agentId: "fe" });
    await harness.dispatch("turn.step", { turnId: "t-fe", index: 0, agentId: "fe", model: "m" });
    expect(forkStateOf(key)).toMatchObject({ status: "ready", point: { basis: "descriptor" } });
    const binding = getBinding(key, "sess-r6", "fe");
    await binding.pinCore();
    expect(binding.graph()?.observations.get(O_INITIAL_PROMPT)?.summary).toBe("Build the demo");
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fe" });
    const forkDir = hostState.sessionDirPath(configDir(), "sess-r6", "fe");
    expect(await dirText(forkDir)).not.toContain(O_INITIAL_PROMPT);
  });

  test("a pin whose base read failed is no answer: the loop's next pin reads the base again", async () => {
    const key = await forkFamily("sess-r16", "ft");
    const detected = served(readyBase(key));
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "ft" });
    await handoff("sess-r16", "ft");
    const descriptorPath = `${hostState.sessionDirPath(configDir(), "sess-r16", "ft")}/${FORK_BASE_FILENAME}`;
    harness.fsRefuse(descriptorPath); // present, but its reads fail
    const binding = getBinding(key, "sess-r16", "ft");
    await expect(binding.pinCore()).rejects.toThrow();
    harness.fsRefuse(null);
    await binding.pinCore();
    expect(served(readyBase(key))).toEqual(detected);
    expect(binding.graph()?.observations.get(O_INITIAL_PROMPT)?.summary).toBe("Build the demo");
  });

  test("a fork whose descriptor is still unwritten, opening a later turn with its own spawn, keeps its base — never cut again", async () => {
    const descriptorPath = `${hostState.sessionDirPath("/cfg", "sess-r22", "fr")}/${FORK_BASE_FILENAME}`;
    harness.fsRefuseWrite(descriptorPath); // its descriptor write keeps failing
    try {
      const key = await forkFamily("sess-r22", "fr");
      const detected = served(readyBase(key));
      // the parent writes on after the fork; the fork's transcript opens with its reference
      peekSessionStorage("sess-r22")?.ledger.append("graph_delta", { n: "after the fork" }, "a2");
      await harness.fsWrite(
        "/t/sess-r22/subagents/agent-fr.jsonl",
        `${JSON.stringify({ type: "fork-context-ref", parentSessionId: "sess-r22", parentLastUuid: "r0" })}\n`,
      );
      await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fr" });
      await handoff("sess-r22", "fr");
      // the resumed loop's first conversation row: its own spawn of a fork
      await harness.dispatch("session.append", {
        ...row("fr-3", "assistant", [spawnBlock("toolu_fg")]),
        agentId: "fr",
      });
      await settle();
      expect(served(readyBase(key))).toEqual(detected);
      expect(JSON.stringify(readyBase(key).records)).not.toContain("after the fork");
    } finally {
      harness.fsRefuseWrite(null);
    }
  });

  test("a known fork's spawn row arriving again restores its base from the descriptor — never a later cut", async () => {
    const key = await forkFamily("sess-r15", "fu");
    const detected = served(readyBase(key));
    const descriptorPath = `${hostState.sessionDirPath(configDir(), "sess-r15", "fu")}/${FORK_BASE_FILENAME}`;
    const written = await harness.fsRead(descriptorPath);
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fu" });
    await handoff("sess-r15", "fu");
    // the loop's first conversation row after its handoff is its spawn row
    await harness.dispatch("session.append", {
      ...row("fu-1", "assistant", [spawnBlock("toolu_fu")]),
      agentId: "fu",
    });
    await settle();
    expect(forkStateOf(key)).toMatchObject({ status: "ready", point: { basis: "descriptor" } });
    expect(served(readyBase(key))).toEqual(detected);
    expect(await harness.fsRead(descriptorPath)).toBe(written);
  });

  test("while a fork's base is PENDING its boundaries capture nothing; once it settles they run", async () => {
    await harness.dispatch("classic.SessionStart", { session_id: "sess-r21", transcript_path: "/t/sess-r21.jsonl" });
    const key = hostState.conversationKey("sess-r21", "fq");
    // a detection neither source answers, whose re-reads never come
    void detectFork(key, "toolu_unknown", {
      candidates: () => [],
      transcriptPath: null,
      readText: () => Promise.reject(new Error("absent")),
      after: () => {},
      cutBase: () => ({ kind: "none", reason: "unused" }),
      persist: () => Promise.resolve(),
    });
    await settle();
    expect(forkStateOf(key)?.status).toBe("pending");
    await harness.dispatch("session.append", {
      ...row("fq-1", "user", text("fork boilerplate"), "prompt"),
      agentId: "fq",
    });
    await harness.dispatch("turn.step", { turnId: "t-fq", index: 0, agentId: "fq", model: "m" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fq" });
    const forkDir = hostState.sessionDirPath(configDir(), "sess-r21", "fq");
    expect(await dirText(forkDir)).not.toContain(O_INITIAL_PROMPT);
    // the base settles (here: none — the fork serves its own state)
    releaseFork(key);
    await harness.dispatch("session.append", { ...row("fq-2", "user", text("next"), "prompt"), agentId: "fq" });
    await harness.dispatch("turn.complete", { answer: "ok", isAborted: false, agentId: "fq" });
    expect(await dirText(forkDir)).toContain(O_INITIAL_PROMPT);
  });
});
