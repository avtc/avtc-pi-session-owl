# session-owl — Claude Code port (development)

All runtime wirings are live and the full gate chain runs behind the repo's
`npm test`. This file carries the port's development notes, gates, and
release runbook.

## Layout

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | the plugin manifest (name `session-owl`; version locked to the repo package version) |
| `.claude-plugin/types/` | the committed generated types of the pinned build |
| `hooks/hooks.json` + `hooks/register.ts` | the single hooks module (all event wiring) |
| `core/` | the vendored host-free core (byte-identical to the pi source modulo the recorded specifier rewrites in `scripts/claude-sync.mjs` (REWRITES) — enforced by `claude-sync --check`) |
| `host/` | the host adapters: capture, compaction, recall, commands, widget, conflicts, rewind, stage runs, storage, settings, usage, dumps, retention, todo bridge |
| `helpers/` | Node CLI helpers (transcript bootstrap; the mirror-retention prune sweep) |
| `shims/` | the engine-shape shims the vendored core compiles against |
| `tests/` | the Node test suites (vitest; run with the repo's `npm test`) |
| `plugin-test/` | the engine-kit twins (`claude plugin test ./claude`) |
| `assets/` | the images the README ships (self-contained with the plugin) |

## Gates (the repo's `npm test` runs them all)

- `claude:sync-check` — the vendored core is byte-identical (modulo the
  recorded specifier rewrite) and versions are locked together
- `claude:validate` / `claude:test` — offline `claude plugin validate` /
  `plugin test` (skip with a warning when no claude binary)
- `live:smoke` — a real offline `claude -p` session proves the plugin loads,
  fires hooks, and serves a forced `owl_recall` round-trip (local mock
  Anthropic endpoint; no network)
- `inertness:smoke` — with hooks disabled (`disableAllHooks: true` and, in a
  second run, `--safe-mode`) the plugin is inert: no load, no writes
- `acceptance-checklist` — `node scripts/acceptance-checklist.cjs` prints
  PASS/FAIL per done-condition area (1–8, 10–13)

## Release runbook

1. Verify the gates: `npm test` (the full chain) + `claude plugin validate
   ./claude` + `claude plugin test ./claude`.
2. `claude/package.json` carries the registry specs (`avtc-claude-logger`,
   `avtc-claude-settings-ui`); refresh `claude/package-lock.json` only
   after the siblings are live on the registry (`npm install` in
   `claude/` — offline they still resolve via `claude/node_modules`).
3. Keep the version lock: the root package.json, `plugin.json`, and
   `claude/package.json` versions move together (one number per repo).
4. Publish: this repository is its own marketplace —
   `.claude-plugin/marketplace.json` at the root lists `./claude` and
   `./claude-subagent-support`, and people install with
   `claude plugin install session-owl --marketplace avtc/avtc-pi-session-owl`.
   Push MAIN (the squash-merge branch; feature branches are never pushed)
   with the versions bumped: the marketplace and the plugin change in one
   push, so Claude Code sees the update. No git tag is made.
5. The engine may rewrite `claude/.claude-plugin/types/` when its build
   differs — leave them as written (restore from HEAD with
   `git show HEAD:<path> > <path>` only when a gate run needs the
   committed baseline).

## Development notes

- Dev installs materialize the family libraries as REAL COPIES under
  `claude/node_modules/`: `cd claude && npm ci` installs them from the
  registry specs in `claude/package.json`. When sibling checkouts of
  `avtc-pi-logger/claude` and `avtc-pi-settings-ui/claude` sit next to this
  repo, `npm run claude:sync` re-materializes the copies from those sources
  and `claude:sync-check` verifies byte-identity; without the siblings, the
  installed copies serve as-is and the checks pass on their presence.
- A `--plugin-dir` plugin loads at process start; restart the CLI after
  code changes (installed-plugin edits are cached by the engine). Avoid
  editing the plugin tree while a session is live: the engine reloads the
  module on file change and every armed in-memory state dies with the
  reload (in-flight stage runs, armed timers, the settings pane). The fresh
  copy hears `session.start` alone — the engine raises no
  `classic.SessionStart` for it — and resumes the session the
  `$.state` marker `session-owl.boundSession` names (a full resume: the
  store reloads behind the loading line). A lost hooks worker takes the same
  path. Run long test sessions against a stable copy of the tree.
  (A healthy session keeps its hooks worker through compaction: the gate
  serves `await_stage` in ~9s slices so the worker's heartbeat never
  starves; live tree edits are the reload path that remains.)
- session-owl declares `session-owl-subagent-support` (the stage spawner
  companion at `../claude-subagent-support`) as a plugin dependency — a
  session that loads `claude/` without the companion refuses to start the
  plugin. Pass the REPO ROOT as one `--plugin-dir` (the engine loads every
  child folder with a `.claude-plugin/`): both plugins come up and the
  local companion copy satisfies the dependency.
- The engine rewrites `claude/.claude-plugin/types/` only opportunistically
  (an engine-fired write when the files are missing or its build differs);
  a real load leaves the committed set untouched. Restore the committed
  baseline with `git show HEAD:<path> > <path>` — never delete the files to
  force a regeneration (no toolchain entry point regenerates them).
