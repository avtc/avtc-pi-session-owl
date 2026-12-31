# session-owl — Claude Code port

Session memory as a background-maintained append-only knowledge graph; its roots become the compaction summary; the agent traverses and regex-searches it to recall verbatim messages, tool calls and results.

![session-owl](assets/images/session-owl-hero.webp)

## Features

- **Persistent memory** — observations (immutable, source-backed) are captured continuously and organized into a semantic node graph that lasts across every compaction.
- **Compaction summary** — at compaction, the graph's root level is refined toward a token budget and rendered into the summary injected at compaction; the full detail remains available to the agent via recall.
- **Task-relative** — a Selector picks the nodes that matter to the current work and the planned next tasks; superseded and stale context drops out.
- **Browse session memory** — `/owl-ls`, `/owl-cat`, `/owl-find` let you list, inspect, and search your memory graph; the `owl_recall` tool lets the agent recall on demand.
- **Agent-initiated compaction** — the agent can schedule a compaction with its own continue notes, and is reminded to at a set context size.
- **Live status widget** — a footer line shows the active maintenance stage, its progress, and its token cost.
- **Fork subagents** — subagents in fork mode are supported: a fork starts with its parent agent's memory.

## Installation

Requires Claude Code 2.1.302 or later.

```bash
claude plugin install session-owl --marketplace avtc/avtc-pi-session-owl
```

## Compatibility

**Claude Code CLI** — tested.

**VS Code extension** — the plugin loads and memory capture works, but plugin UI does not render there: no status widget, and the `/owl-*` commands produce no visible output (the engine draws plugin UI on the terminal surface only). Stage-agent output appears in the main chat window instead. Not thoroughly tested.

**Claude Desktop** — tested.

**Other surfaces** — not tested.

After finishing, session-owl's background agents are shown as stopped (a red circle in the CLI for ~30s) — normal behavior, working around anthropics/claude-code#99417.

## How it works

session-owl runs three maintenance stages:

1. **Observer** — watches the session turn-by-turn and captures observations: condensed, source-backed facts. Each captured fact becomes a node in the graph.
2. **Builder** — maintains the graph: groups, merges, supersedes, and re-rates nodes so the structure stays coherent and bounded.
3. **Selector** — curates a task-relative view (the active set) from the maintained graph.

At compaction, the active set is rendered into the compaction summary that is injected afterward — the agent's post-compaction memory:

```
# Memory
Your session memory — the top level of a tree; each id opens deeper detail via owl_recall.
Legend: 📁 n.. node · 📄 o.. observation (obs) · importance crit high med low (how much it matters if lost) · 🆕new (not yet processed) 📦archived 🪦obsolete · 2nodes 3obs (direct children) · 34lines 412tokens (direct children observations full details size)

## Memory use
The root view is a navigation index into retained session memory: the lines name what exists; the detail, evidence, rationale, and results live in the tree behind them, across the whole session (see the totals). Recall before relying on session-derived understanding: search memory, or expand a visible related id — a complete-looking label still summarizes only the surface, and relevant context often sits deeper than the root. Use {"ids":["n23"]} to expand, {"query":"…"} to search, and add "fullDetails":true when exact messages, tool output, or rationale matter.

## Initial prompt
Redesign the auth flow: move JWT validation to middleware and drop the legacy login form.

## Active set
📁 nGoal · crit · Redesign auth flow (JWT middleware, drop legacy login) · 3nodes 1obs · 2lines 45tokens · Jul 28 14:30 — Jul 29 09:15
📁 n12 · high · Auth flow redesign · 1obs · 2lines 15tokens · Jul 28 14:30 — Jul 29 09:15
📁 n8 · high · Decisions · 5obs · 214lines 5100tokens · Jul 28 14:30 — Jul 29 09:15
📁 n6 · 📦low · Old login form · 2obs · 96lines 2300tokens · Jul 27 09:00 — Jul 27 18:00
📁 nIrrelevant · med · Irrelevant · 4obs · 12lines 260tokens · Jul 28 14:30 — Jul 29 09:15
---
Source tree total: 237 nodes (4 levels) · 273 observations · 10k lines 576k tokens of details · 3 compactions

## Recently touched
Jul 29 09:10 read src/auth/middleware.ts:1-40,120-180
Jul 29 09:12 edit src/auth/jwt.ts
Jul 29 09:15 write src/auth/index.ts
```

After compaction the agent continues with this summary alongside Claude Code's own recent-context tail.

## Benchmarks

Self-run benchmarks (one authored scenario, N=3 continuations per arm, LLM-judge scored) against bare pi and pi-observational-memory, driven by our compaction benchmark harness. Agent glm-5.3; session-owl-builder is the default configuration:

| Recall accuracy | bare pi | om-default | session-owl-builder | session-owl-selector | om-full |
|---|---|---|---|---|---|
| Facts the user asked to remember (direct probes) | 100% | 87% | 100% | 100% | 90% |
| Topics cued from summary, agent has to call tools to recall details | 21% | 23% | 78% | 77% | 43% |
| No trace in the summary or kept tail, agent has to search through session memory or deduct | 11% | 22% | 100% | 56% | 22% |

Arms: **bare pi** — native compaction summary, no memory extension; **om-default** — pi-observational-memory (v2 fork) at the default threshold, observations fit — Reflector/Pruner stay idle; **om-full** — observations exceed the threshold, Reflector + Pruner run.

Full reports: [agent glm-5.3 · background qwen3.8-27B](https://github.com/avtc/avtc-pi-session-owl/blob/main/docs/benchmarks/report-agent-glm5.3-bg-qwen3.8-27b.md) · [agent qwen3.8-27B fp16 · xhigh](https://github.com/avtc/avtc-pi-session-owl/blob/main/docs/benchmarks/report-qwen3.8-27b-fp16-xhigh-everything.md)

## The memory graph

The graph is a containment tree of **nodes** (folders) holding **observations** (leaves). It renders the same way everywhere — the agent's `owl_recall`, the Builder and Selector tools, and the `/owl-ls`/`/owl-cat`/`/owl-find` commands:

```
📁 nGoal · crit · The session goal · 4nodes 1obs · 2lines 45tokens · Jul 28 14:30
  📁 n12 · high · Auth flow redesign · 1obs · 2lines 15tokens · Jul 28 14:30 — Jul 29 09:15
    📄 o31 · med · JWT validation moved to middleware · 2lines 15tokens · Jul 28 14:30
  📁 n8 · high · Decisions · 5obs · 214lines 5100tokens · Jul 28 14:30 — Jul 29 09:15
  📁 n6 · 📦low · Old login form · 2obs · 96lines 2300tokens · Jul 27 09:00 — Jul 27 18:00
  📁 n3 · 🪦med · YAML config · → n8 · 1obs · 1line 12tokens · Jul 27 09:00
📁 n5 · med · Scratch · 2obs · 38lines 900tokens · Jul 28 14:30 — Jul 29 09:15
```

(*📁* *n..* node · *📄* *o..* observation (obs); importance *crit*/*high*/*med*/*low* (how much it matters if lost); state glyphs *🆕* new (not yet processed) · *📦* archived · *🪦* obsolete; 2nodes 3obs (direct children) · 34lines 412tokens (direct children observations full details size).)

**How the agent operates it.** The Builder and Selector navigate and edit the graph with filesystem-style tools — `ls`, `cat`, `find` to read; `mkdir`, `mv`, `merge`, `supersede` (Builder-only), `set_meta` to reorganize; `try_finish` to converge the root view on its budget. The Builder maintains the source graph; the Selector builds a curated copy (the active set) for the summary. The agent itself uses the read-only `owl_recall` to fetch and search on demand.

## Status widget

While session-owl works, a footer line shows the active stage, its progress, and its token cost:

```
🦉 1005(+11) obs 150/371 → 95 roots 35k/40k · 8.0k/262k · 3.4k tok · +3 obs
```

(observation/node counts with deltas since the stage started · chunk batch N/M during an observe run · root-view tokens vs budget · context-window usage · streamed output tokens · observations accepted in the current chunk but not yet persisted — appears only while a chunk is actively recording).

## Tools

| Tool | Description |
|---|---|
| `owl_recall` | Recall from memory — fetch by id, filter by time range, or regex search. Targets the rendered tree (selected-root or observations-root). |
| `owl_compact` | Agent-initiated compaction — schedule the compaction at the end of this turn, attaching continue notes. |

### Tool visibility

Observer/builder/selector stage tools are hidden from the main agent. With the default base URL the engine defers them on its own; when the base URL is overridden, set `ENABLE_TOOL_SEARCH=true` to keep that deferral. Running `/context` in the main session surfaces the hidden session-owl tool names to the main agent — not critical: a direct call is denied with an instruction to use `owl_recall`.

## Commands

| Command | Description |
|---|---|
| `/owl-status` | Show memory stats and per-phase token/cost usage (since last compaction and since session start) |
| `/owl-ls [nodeId]` | List root nodes, or a node's children |
| `/owl-cat <id>` | Show a node (with its observations) or a single observation in full |
| `/owl-find <query>` | Search memory (regex; current items) |
| `/owl-find-all <query>` | Search memory (regex; everything, including superseded) |
| `/owl-rescan` | Discard the current memory graph and re-observe the entire session from the start (asks confirmation). With `--reuse-observations`: rebuild the graph structure from the collected observations without re-observing |
| `/owl-reobserve-0-obs-chunks` | Re-observe session ranges that were skipped with zero observations (repair after a degraded model run) |
| `/owl-settings` | Open the settings UI |

`/owl-status` output:

![owl:status](assets/images/owl-status.png)

`/owl-settings` — the settings pane:

![owl:settings](assets/images/owl-settings.png)

The value picker:

![owl:settings-dropdown](assets/images/owl-settings-dropdown.png)

## Configuration

Five independent mode axes, all live-toggleable mid-session:

| Setting | Options | Default |
|---|---|---|
| `observerMode` | `on-threshold` · `on-compaction` | `on-threshold` |
| `builderMode` | `on-compaction` · `each-N-observations` · `on-session-context-threshold` · `on-root-view-threshold` | `each-N-observations` |
| `selectorMode` | `on-compaction` · `on-session-context-threshold` | `on-compaction` |
| `renderMode` | `selected-root` (Selector curates) · `observations-root` (the Builder's root view) | `observations-root` |
| `subagentMode` | `inherited` (same as the main conversation) · `on-compaction` (captured only when the subagent itself compacts) · `disabled` | `on-compaction` |

The defaults keep the observations graph in shape, so when a compaction is triggered the summary is immediately provided — tune the modes and thresholds to your model and workload. Two shape knobs — `rootViewTargetNodes` (how many roots to aim for; no target = the agent shapes the root view on its own) and `rootViewStrategy` (task · category · recency · importance · topic) — advise the Builder and Selector on the root view's organization. See [CONFIGURATION.md](https://github.com/avtc/avtc-pi-session-owl/blob/main/docs/CONFIGURATION.md) for the full schema reference (every knob, defaults, per-component model presets).

Plugin-spawned agents (session-owl's own included) are ignored, and their compaction is left to Claude Code. `subagentMode` covers all other subagents.

### Background stages on another provider's model

The Observer, Builder and Selector can run on a cheaper or local model while your session stays on Claude. This takes a proxy that routes by model name: [sampling-proxy](https://github.com/avtc/sampling-proxy) (by the same author) keeps your Claude subscription login for Claude models and sends the models you name to other providers. This is optional, and you can use any other proxy that does the same.

Add the model to Claude Code's `modelPicker` setting and it appears in `/owl-settings`. Set `ENABLE_TOOL_SEARCH=true` (see [Tool visibility](#tool-visibility)). Anthropic does not support routing Claude Code to non-Claude models.

## Conflicts with other mods

Claude Code runs every plugin's `session.compact` hook; when two mods both answer compaction, the session's summary is contested. Session Owl detects this at every start — it fingerprints the loaded plugins' declared events (the same surface `claude plugin validate` prints), watches for foreign compaction answers and compaction-shaped session rows, and when it finds a conflict it stays dormant: no observations are collected, compaction falls through to the native or foreign handler, and the widget shows a paused line:

```text
🦉 ⚠ paused — other-mod@x also handles compaction (/owl-status)
```

The pause is runtime-only (nothing is written to your settings): remove the other mod and restart, or toggle `ignoreConflicts` in /owl-settings — session-owl resumes immediately, even mid-session.

### Forcing session-owl on

If you deliberately run session-owl alongside another compaction handler (e.g. for benchmarking), set `ignoreConflicts: true` in /owl-settings. You are choosing that fight knowingly.

## Development

The port's development notes, gates, and release runbook live in [DEVELOPMENT.md](DEVELOPMENT.md).

## Full suite

Check out the full suite of related extensions, [avtc-pi](https://github.com/avtc/avtc-pi) — deterministic feature development, subagent delegation, working-memory, behavioral learning, parallel-work guardrails, durable decisions, notifications, and more.

Developed with [Z.ai](https://z.ai/subscribe?ic=N5IV4LLOOV) — get 10% off your subscription via this referral link.

## License

MIT
