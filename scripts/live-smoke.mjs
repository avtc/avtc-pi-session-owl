#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Live smoke gate: the REAL plugin loads and fires hooks in a full offline
// `claude -p` session. A local mock answers the Anthropic messages endpoint,
// so no gateway, keys, or network are needed — only the claude binary itself
// (absent binary => explicit skip-with-warning, same degradation as
// claude-validate).
//
// Phase 1 (load/fire): fixed "ok" reply — session exits 0; the debug log
// carries the plugin's "hooks module session-owl@inline loaded" line; no
// "did not load" refusal; the model answer arrived.
//
// Phase 2 (serve round-trip): a sequenced mock forces ONE owl_recall
// tool_use — the debug log must show the tool REGISTERED (visible after
// <N>ms) and the transcript's tool_result row must carry the real serve
// (non-empty content, not an error row).
//
// Phase 3 (fork subagent): a content-routed mock has the main loop spawn a
// fork subagent, and the fork call owl_recall for the initial prompt — the
// plugin log must show the fork's base ready, the fork's directory must hold
// its fork-base.json, and the fork's recall must serve the parent's prompt.
//
// Phase 4 (worktree): in a scratch git repository the main loop enters a
// worktree (Claude Code moves the session's transcript into the worktree's
// projects directory), then spawns a fork — the plugin must follow the moved
// transcript quietly (its marker too), the fork must still serve the
// parent's prompt, and a resume from the worktree must serve the same memory.
// Skipped when git is not available.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runClaude, startMockServer, startRoutedMock, startSequencedMock, typesGuard } from "./lib/smoke-kit.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
// the REPO ROOT as one --plugin-dir: the engine loads every child folder
// with a .claude-plugin/ under it — claude/ (session-owl) and
// claude-subagent-support/ (the stage spawner companion) together, and the
// local companion copy satisfies session-owl's declared dependency
const pluginDir = resolve(here, "..");

// skip-with-warning when the binary is missing (dev boxes without claude)
const probe = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 15_000 });
if (probe.error || probe.status !== 0) {
  console.warn("[live-smoke] claude binary not available — skipping (install Claude Code to run this gate)");
  process.exit(0);
}

const { server, base } = await startMockServer();
const cfg = mkdtempSync(join(tmpdir(), "owl-live-smoke-"));
const debugFile = join(cfg, "debug.log");

// the committed generated types of BOTH plugin trees must survive the run
const restoreOwlTypes = typesGuard(resolve(here, "../claude"));
const restoreCompanionTypes = typesGuard(resolve(here, "../claude-subagent-support"));
const restoreTypes = () => {
  restoreOwlTypes();
  restoreCompanionTypes();
};
const t0 = Date.now();

const r = await runClaude(
  ["-p", "say ok", "--dangerously-skip-permissions", "--plugin-dir", pluginDir, "--debug-file", debugFile],
  {
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: cfg,
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_AUTH_TOKEN: "smoke",
      ANTHROPIC_MODEL: "mock-model",
    },
    cwd: cfg,
  },
);

const log = existsSync(debugFile) ? readFileSync(debugFile, "utf8") : "";
const loaded = log.includes("hooks module session-owl@inline loaded");
const companionLoaded = log.includes("hooks module session-owl-subagent-support@inline loaded");
const refused = log.includes("did not load");
const answered = String(r.stdout).trim().length > 0;
const ok1 = r.status === 0 && loaded && companionLoaded && !refused && answered;

// --- phase 2: the serve round-trip (a forced owl_recall call) -----------------
const RECALL = "mcp__session-owl__owl_recall";
const TU = "tu_smoke_recall";
const seq = await startSequencedMock(RECALL, { take: 0 }, TU);
const cfg2 = mkdtempSync(join(tmpdir(), "owl-live-smoke-serve-"));
const debug2 = join(cfg2, "debug.log");
const t1 = Date.now();
const r2 = await runClaude(
  ["-p", "use the memory tool", "--dangerously-skip-permissions", "--plugin-dir", pluginDir, "--debug-file", debug2],
  {
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: cfg2,
      ANTHROPIC_BASE_URL: seq.base,
      ANTHROPIC_AUTH_TOKEN: "smoke",
      ANTHROPIC_MODEL: "mock-model",
    },
    cwd: cfg2,
  },
);
const log2 = existsSync(debug2) ? readFileSync(debug2, "utf8") : "";
const registered = new RegExp(`${RECALL} visible after \\d+ms`).test(log2);
// the model's tool_result row for the forced call (the serve's truth)
let servedRow = null;
const projectsDir = join(cfg2, "projects");
if (existsSync(projectsDir)) {
  for (const dir of readdirSync(projectsDir)) {
    const full = join(projectsDir, dir);
    for (const f of readdirSync(full)) {
      const p = join(full, f);
      if (!existsSync(p) || statSync(p).size === 0) continue;
      for (const line of readFileSync(p, "utf8").split("\n")) {
        if (!line.includes(TU)) continue;
        try {
          const row = JSON.parse(line);
          if (row.type === "user" && Array.isArray(row.message?.content)) {
            for (const block of row.message.content) {
              if (block.type === "tool_result" && block.tool_use_id === TU) servedRow = block;
            }
          }
        } catch {
          // non-json line
        }
      }
    }
  }
}
const served = servedRow !== null && servedRow.is_error !== true && String(servedRow.content ?? "").length > 0;
const ok2 = r2.status === 0 && registered && served;
const ms = Date.now() - t0;
const ms2 = Date.now() - t1;

// --- phase 3: a fork subagent serves its parent's memory ----------------------
const MARK = "SMOKE_MAIN build the demo";
const TU_AGENT = "tu_smoke_fork";
const TU_FORK_RECALL = "tu_smoke_fork_recall";
const routed = await startRoutedMock((body) => {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const all = JSON.stringify(msgs);
  const last = JSON.stringify(msgs.at(-1)?.content ?? "");
  const tools = Array.isArray(body.tools) ? body.tools.map((t) => t.name) : [];
  if (all.includes(TU_FORK_RECALL)) return [{ type: "text", text: "fork done" }];
  // the fork: its directive follows the parent's conversation
  if (all.includes("Your directive") && tools.includes(RECALL)) {
    return [{ type: "tool_use", id: TU_FORK_RECALL, name: RECALL, input: { ids: ["oInitialPrompt"] } }];
  }
  if (all.includes(MARK) && tools.includes("Agent")) {
    if (last.includes(TU_AGENT)) return [{ type: "text", text: "main done" }];
    const input = { description: "smoke", subagent_type: "fork", prompt: "recall the parent memory" };
    return [{ type: "tool_use", id: TU_AGENT, name: "Agent", input }];
  }
  return [{ type: "text", text: "ok" }];
});
const cfg3 = mkdtempSync(join(tmpdir(), "owl-live-smoke-fork-"));
const t2 = Date.now();
const r3 = await runClaude(["-p", MARK, "--dangerously-skip-permissions", "--plugin-dir", pluginDir], {
  env: {
    ...process.env,
    CLAUDE_CONFIG_DIR: cfg3,
    ANTHROPIC_BASE_URL: routed.base,
    ANTHROPIC_AUTH_TOKEN: "smoke",
    ANTHROPIC_MODEL: "mock-model",
  },
  cwd: cfg3,
  timeoutMs: 180_000,
});
/** Every file under a directory. */
function filesUnder(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(p, out);
    else out.push(p);
  }
  return out;
}
const files3 = filesUnder(cfg3);
const pluginLog = files3
  .filter((p) => /avtc-pi-session-owl[\\/]\d+\.log$/.test(p))
  .map((p) => readFileSync(p, "utf8"))
  .join("\n");
// the session and the fork, by their transcripts' file names
// (the fork's: the subagent transcript holding its recall — stage agents
// may have transcripts of their own)
const forkTranscript = files3.find(
  (p) => /[\\/]subagents[\\/]agent-[^\\/]+\.jsonl$/.test(p) && readFileSync(p, "utf8").includes(TU_FORK_RECALL),
);
const mainTranscript = files3.find((p) => /[\\/]projects[\\/][^\\/]+[\\/][^\\/]+\.jsonl$/.test(p));
const agentId = forkTranscript?.match(/agent-([^\\/]+)\.jsonl$/)?.[1] ?? "<none>";
const sessionId = mainTranscript?.match(/([^\\/]+)\.jsonl$/)?.[1] ?? "<none>";
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// the fork's base holds the parent's rows; its descriptor sits in the fork's
// own directory; its recall is served for the fork's key
const baseReady = new RegExp(`fork: base ready key=${escaped(`${sessionId}|${agentId}`)} rows=[1-9]`).test(pluginLog);
const descriptor = files3.some((p) => p.endsWith(join("sessions", `${sessionId}-${agentId}`, "fork-base.json")));
const recallRouted = pluginLog.includes(`owl_recall agent=${agentId}`);
let forkRecall = null;
for (const p of forkTranscript === undefined ? [] : [forkTranscript]) {
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.includes(TU_FORK_RECALL)) continue;
    try {
      for (const block of JSON.parse(line).message?.content ?? []) {
        if (block.type === "tool_result" && block.tool_use_id === TU_FORK_RECALL) forkRecall = block;
      }
    } catch {
      // non-json line
    }
  }
}
const recalled = forkRecall !== null && forkRecall.is_error !== true && JSON.stringify(forkRecall).includes(MARK);
const ok3 = r3.status === 0 && baseReady && descriptor && recallRouted && recalled;
const ms3 = Date.now() - t2;

// --- phase 4: the session follows its transcript into a worktree -------------
const WT_MARK = "SMOKE_WT build the demo";
const TU_WT_SEARCH = "tu_smoke_wt_search";
const TU_WT_ENTER = "tu_smoke_wt_enter";
const TU_WT_FORK = "tu_smoke_wt_fork";
const TU_WT_FORK_RECALL = "tu_smoke_wt_fork_recall";
const TU_WT_RESUME_RECALL = "tu_smoke_wt_resume_recall";
const wtMock = await startRoutedMock((body) => {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const all = JSON.stringify(msgs);
  const tools = Array.isArray(body.tools) ? body.tools.map((t) => t.name) : [];
  const recall = (id) => [{ type: "tool_use", id, name: RECALL, input: { ids: ["oInitialPrompt"] } }];
  if (all.includes(TU_WT_FORK_RECALL)) return [{ type: "text", text: "fork done" }];
  if (all.includes("Your directive") && tools.includes(RECALL)) return recall(TU_WT_FORK_RECALL);
  // the resumed session recalls its initial prompt
  if (all.includes("SMOKE_WT_RESUME") && tools.includes(RECALL)) {
    return all.includes(TU_WT_RESUME_RECALL) ? [{ type: "text", text: "resumed" }] : recall(TU_WT_RESUME_RECALL);
  }
  // the main loop loads EnterWorktree (a deferred tool), enters, then forks
  if (all.includes(WT_MARK) && tools.includes("Agent")) {
    if (!all.includes(TU_WT_SEARCH)) {
      return [{ type: "tool_use", id: TU_WT_SEARCH, name: "ToolSearch", input: { query: "select:EnterWorktree" } }];
    }
    if (!all.includes(TU_WT_ENTER)) {
      return [{ type: "tool_use", id: TU_WT_ENTER, name: "EnterWorktree", input: { name: "smoke-wt" } }];
    }
    if (!all.includes(TU_WT_FORK)) {
      const input = { description: "smoke", subagent_type: "fork", prompt: "recall the parent memory" };
      return [{ type: "tool_use", id: TU_WT_FORK, name: "Agent", input }];
    }
    return [{ type: "text", text: "main done" }];
  }
  return [{ type: "text", text: "ok" }];
});
const cfg4 = mkdtempSync(join(tmpdir(), "owl-live-smoke-wt-"));
const proj4 = join(cfg4, "repo");
const t3 = Date.now();
const wtEnv = {
  ...process.env,
  CLAUDE_CONFIG_DIR: join(cfg4, "cfg"),
  ANTHROPIC_BASE_URL: wtMock.base,
  ANTHROPIC_AUTH_TOKEN: "smoke",
  ANTHROPIC_MODEL: "mock-model",
};
const git4 = (...args) =>
  spawnSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", ...args], {
    cwd: proj4,
    encoding: "utf8",
  });
mkdirSync(proj4);
mkdirSync(wtEnv.CLAUDE_CONFIG_DIR);
writeFileSync(join(proj4, "README.md"), "smoke\n");
const gitReady = [git4("init", "-q"), git4("add", "README.md"), git4("commit", "-q", "-m", "init")].every(
  (g) => g.status === 0,
);
/** A tool_result block of a transcript, by its tool_use id. */
function toolResultIn(path, id) {
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes(id)) continue;
    try {
      for (const block of JSON.parse(line).message?.content ?? []) {
        if (block.type === "tool_result" && block.tool_use_id === id) return block;
      }
    } catch {
      // non-json line
    }
  }
  return null;
}
const carriesMark = (block) => block !== null && block.is_error !== true && JSON.stringify(block).includes(WT_MARK);
const wtArgs = ["--dangerously-skip-permissions", "--plugin-dir", pluginDir];
let ok4 = true;
let wtLine = "skipped (git not available)";
if (gitReady) {
  const r4 = await runClaude(["-p", WT_MARK, ...wtArgs], { env: wtEnv, cwd: proj4, timeoutMs: 180_000 });
  const files4 = filesUnder(cfg4);
  const log4 = files4
    .filter((p) => /avtc-pi-session-owl[\\/]\d+\.log$/.test(p))
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
  // the session's transcript went into the worktree's projects directory
  const wtTranscript = files4.find(
    (p) => /--claude-worktrees-smoke-wt[\\/][^\\/]+\.jsonl$/.test(p) && readFileSync(p, "utf8").includes(TU_WT_ENTER),
  );
  const wtSession = wtTranscript?.match(/([^\\/]+)\.jsonl$/)?.[1] ?? "<none>";
  const moved = /transcript moved: \S+ -> \S+--claude-worktrees-smoke-wt[\\/]\S+\.jsonl/.test(log4);
  const quiet = !log4.includes("live chain stat failed");
  const markerFile = files4.find((p) => p.endsWith(join("sessions", wtSession, ".session.json")));
  const marker = markerFile !== undefined && readFileSync(markerFile, "utf8").includes("--claude-worktrees-smoke-wt");
  // a fork spawned after the move still gets its parent's memory
  const wtFork = files4.find(
    (p) => /[\\/]subagents[\\/]agent-[^\\/]+\.jsonl$/.test(p) && readFileSync(p, "utf8").includes(TU_WT_FORK_RECALL),
  );
  const forked = wtFork !== undefined && carriesMark(toolResultIn(wtFork, TU_WT_FORK_RECALL));
  // a resume from the worktree serves the same memory
  const r5 = await runClaude(["-p", "SMOKE_WT_RESUME continue", "--resume", wtSession, ...wtArgs], {
    env: wtEnv,
    cwd: join(proj4, ".claude", "worktrees", "smoke-wt"),
    timeoutMs: 120_000,
  });
  const resumed =
    r5.status === 0 && wtTranscript !== undefined && carriesMark(toolResultIn(wtTranscript, TU_WT_RESUME_RECALL));
  ok4 = r4.status === 0 && wtTranscript !== undefined && moved && quiet && marker && forked && resumed;
  wtLine = `${ok4 ? "ok" : "FAIL"} (exit=${r4.status}, moved=${moved}, quiet=${quiet}, marker=${marker}, forked=${forked}, resumed=${resumed}, ${Date.now() - t3}ms)`;
}

const ok = ok1 && ok2 && ok3 && ok4;
console.log(
  `[live-smoke] ${ok ? "ok" : "FAIL"} (exit=${r.status}, loadLine=${loaded}, refused=${refused}, answered=${answered}, ${ms}ms)`,
);
console.log(
  `[live-smoke] serve: ${ok2 ? "ok" : "FAIL"} (exit=${r2.status}, registered=${registered}, served=${served}, ${ms2}ms, claude ${String(probe.stdout).trim()})`,
);
if (!ok2 && servedRow === null) console.log("[live-smoke] serve: no tool_result row found for the forced call");
console.log(
  `[live-smoke] fork: ${ok3 ? "ok" : "FAIL"} (exit=${r3.status}, baseReady=${baseReady}, descriptor=${descriptor}, routed=${recallRouted}, recalled=${recalled}, ${ms3}ms)`,
);
console.log(`[live-smoke] worktree: ${wtLine}`);
if (!ok1 || !ok2 || !ok3) {
  console.log(
    "[live-smoke] stderr tail:",
    String((ok3 ? (r2.stderr ?? r.stderr) : r3.stderr) ?? "")
      .split("\n")
      .filter(Boolean)
      .slice(-4)
      .join(" | ")
      .slice(0, 500),
  );
}
server.close();
seq.server.close();
routed.server.close();
wtMock.server.close();
restoreTypes();
rmSync(cfg, { recursive: true, force: true });
rmSync(cfg2, { recursive: true, force: true });
rmSync(cfg3, { recursive: true, force: true });
rmSync(cfg4, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
