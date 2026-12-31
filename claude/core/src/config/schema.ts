// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  PresetElement,
  RegisterSettingsOptions,
  SettingSchema,
  SettingsHandle,
  SettingsSchema,
  SettingsTabSchema,
  TypeDefinition,
} from "avtc-pi-settings-ui";
import { registerSettingsCommand, registerTypeDefinition, settingsFilePaths } from "../../../node_modules/avtc-claude-settings-ui/dist/index.js";

/** Indirection over registerSettingsCommand so tests can inject a fake WITHOUT
 *  vi.mock(avtc-pi-settings-ui) — under isolate:false a module mock of this dep
 *  races against the many test files that import schema.ts (loading the REAL
 *  module), causing flaky clobbering. The seam keeps the mock local + deterministic. */
let registerFn: typeof registerSettingsCommand = registerSettingsCommand;

/** Test-only: inject a fake registerSettingsCommand (or restore the real one with null). */
export function _setRegisterSettingsCommand(fn: typeof registerSettingsCommand | null): void {
  registerFn = fn ?? registerSettingsCommand;
}

// ---------------------------------------------------------------------------
// SessionOwlConfig — the typed shape returned by getSessionOwlSettings()
// ---------------------------------------------------------------------------

/** Root-view organization axis injected into the Builder and Selector prompts. */
export type RootViewStrategy = "balanced" | "by-task" | "by-category" | "by-recency" | "by-importance" | "by-topic";

/** The `model` settings resolve to a `provider/id` string, or `null` = fall through to
 *  defaultModel (then the session model). `commandResultCap` / `observerToolBlockCapTokens`
 *  allow `null` = no limit / no truncation (the "No limit" presets). */
export interface SessionOwlConfig {
  // General
  enabled: boolean;
  /** How session-owl treats subagents: inherited = the same treatment as
   *  the main conversation; on-compaction = their memory is captured only
   *  when the subagent itself compacts (small subagents that never compact
   *  are skipped entirely); disabled = session-owl is off for subagents. */
  subagentMode: "inherited" | "disabled" | "on-compaction";
  /** Register even when a conflicting compaction extension is detected
   *  (deliberate co-run, e.g. benchmarking). */
  ignoreConflicts: boolean;
  /** Never render non-redacted thinking blocks in any verbatim render that
   *  could reach a model — owl_recall details and grep excerpts, Observer
   *  and Selector input, the Builder/Selector read tools. */
  hideThinking: boolean;
  defaultModel: string | null;
  /** Thinking level for all stages when a stage doesn't override. null = reuse
   *  the session's thinking level (ctx.thinkingLevel). "off" = no thinking. */
  defaultThinkingLevel: string | null;
  renderMode: "selected-root" | "observations-root";
  /** Agent-initiated compaction: off = the owl_compact tool is never
   *  registered; on = the agent may schedule a compaction with continue
   *  notes; "on>Nk" = only above Nk tokens of context. */
  agentCompact: string;
  /** The context size ("NK", or "-NK" = N thousand before the model's window
   *  is full) at which the agent is reminded, once per compaction, to
   *  schedule one; "off" = never. */
  compactReminder: string;
  observerMode: "on-threshold" | "on-compaction";
  builderMode: "on-compaction" | "each-N-observations" | "on-session-context-threshold" | "on-root-view-threshold";
  selectorMode: "on-compaction" | "on-session-context-threshold";
  /** Advice for the Builder/Selector on how many roots to keep. null = no advice
   *  (the prompts' lean/budget wording is excised; the agent shapes the root on
   *  its own — the mechanical try_finish budget still gates). A number = the
   *  count hint replaces that wording. */
  rootViewTargetNodes: number | null;
  /** Organization axis for roots, injected into the Builder/Selector prompts. */
  rootViewStrategy: RootViewStrategy;
  commandResultCap: number | null;
  /** Find/owl_recall search execution timeout. Runs in a worker thread; a
   *  pattern still running past this is stopped. */
  findTimeoutMs: number;
  /** Per-LLM-call timeout for the Observer/Builder/Selector stages. A single
   *  response (one agentLoop turn) that runs longer is aborted. null = no
   *  limit. Bounds runaway/stalled generation so it can't pin a background run. */
  llmCallTimeoutMs: number | null;
  /** Max estimated tokens (chars/4) in any one cat/find/ls/owl_recall result
   *  text. Overflow pages with afterId (terse list) or stops expansion
   *  (fullDetails/grep); a single-observation target is unbudgeted in any mode.*/
  toolResultTokenBudget: number;
  /** Max dump files kept per stage under <harnessDir>/session-owl/dumps/<project>/ (0 = off). */
  debugDumpLimit: number;
  // Observer
  observerModel: string | null;
  observerThresholdTokens: number;
  observerIncludeThinking: boolean;
  observerToolBlockCapTokens: number | null;
  /** Maximum output tokens per Observer LLM call (per turn). */
  observerMaxTokens: number;
  /** Thinking level for the Observer. null = inherit defaultThinkingLevel. */
  observerThinkingLevel: string | null;
  // Builder
  builderModel: string | null;
  builderEveryNObservations: number;
  builderSessionContextThresholdTokens: number;
  builderRootViewThreshold: number;
  /** The ensure-ready fast-path: after the Observer's compaction catch-up,
   *  when the root view is already under builderRootViewThreshold, skip the
   *  Builder run entirely (mid-catch-up and turn_end trigger runs are never
   *  skipped by it — a fired trigger runs). When on, the each-N-observations
   *  trigger additionally fires when the root view reaches
   *  builderRootViewThreshold — the cadence maintains the budget this skip
   *  relies on. Default true. */
  builderSkipWithinBudget: boolean;
  maxBuilderPasses: number;
  /** Maximum output tokens per Builder LLM call (per turn). */
  builderMaxTokens: number;
  /** Thinking level for the Builder. null = inherit defaultThinkingLevel. */
  builderThinkingLevel: string | null;
  // Selector
  selectorModel: string | null;
  selectorSessionContextThresholdTokens: number;
  selectorRootViewThreshold: number;
  maxSelectorPasses: number;
  /** Maximum output tokens per Selector LLM call (per turn). */
  selectorMaxTokens: number;
  /** Thinking level for the Selector. null = inherit defaultThinkingLevel. */
  selectorThinkingLevel: string | null;
}

// ---------------------------------------------------------------------------
// DEFAULT_CONFIG — the canonical defaults. Single source of truth: the schema's
// `defaultValue` fields read FROM this object, so the two can never drift.
// Frozen so the `enabled=false` off-path and tests share one immutable copy.
// ---------------------------------------------------------------------------

const DEFAULT_RENDER_MODE = "observations-root";
const DEFAULT_OBSERVER_MODE = "on-threshold";
const DEFAULT_BUILDER_MODE = "each-N-observations";
const DEFAULT_SELECTOR_MODE = "on-compaction";
const DEFAULT_ROOT_VIEW_STRATEGY: RootViewStrategy = "balanced";
const NO_TARGET: number | null = null;
const NO_MODEL: string | null = null;
const NO_LIMIT: number | null = null;
/** loadSettingsIntoMemory args: `undefined` makes avtc-pi-settings-ui fall back to its
 *  defaults (cwd → process.cwd(); globalDir unchanged) — same convention as the settings-ui
 *  factory's NO_GLOBAL_DIR. */
const RELOAD_USE_DEFAULT_CWD: string | undefined = undefined;
const RELOAD_KEEP_GLOBAL_DIR: string | undefined = undefined;
const DEFAULT_FIND_TIMEOUT_MS = 30_000;
const DEFAULT_LLM_CALL_TIMEOUT_MS = 1_200_000;
const MIN_LLM_CALL_TIMEOUT_MS = 1000;
const DEFAULT_OBSERVER_MAX_TOKENS = 16384;
const DEFAULT_BUILDER_MAX_TOKENS = 32768;
const DEFAULT_SELECTOR_MAX_TOKENS = 65536;
const MIN_MAX_TOKENS = 1;
const DEFAULT_TOOL_RESULT_TOKEN_BUDGET = 6000;
const MIN_TOOL_RESULT_TOKEN_BUDGET = 512;
const DEFAULT_FAST_PATH = true;
const DEFAULT_AGENT_COMPACT = "on";
const DEFAULT_COMPACT_REMINDER = "-70K";

/** Canonical agent-compact threshold form: `on>NK` (e.g. `on>40K`). No leading zero. */
const AGENT_COMPACT_THRESHOLD_REGEX = /^on>([1-9]\d*)K$/;

/** The agentCompact setting's type: the `off`/`on`/`on>NK` presets plus
 *  free-typed thresholds — `on>40K` directly, or a bare number ("40")
 *  canonicalized to `on>40K`. Invalid input returns undefined; the gate
 *  resets to default. */
const agentCompactThresholdType: TypeDefinition<string> = {
  id: "agent-compact-threshold",
  valueType: "string",
  parse: (input, ctx) => {
    for (const [label, value] of ctx.presets) {
      if (label === input || String(value) === input) return value as string;
    }
    const match = /^on>([1-9]\d*)[kK]$/i.exec(input.trim());
    if (match !== null) return `on>${match[1]}K`;
    const num = Number.parseInt(input.trim(), 10);
    if (!Number.isNaN(num) && num >= 1) return `on>${num}K`;
    return undefined;
  },
  format: (value) => value,
  toInputPrefill: (value) => {
    const match = AGENT_COMPACT_THRESHOLD_REGEX.exec(value);
    return match !== null ? (match[1] as string) : "";
  },
  supportsCustomValues: true,
  errorMessage: "Enter a compact threshold (e.g. 300)",
};

/** The agentCompact type, exported for tests (registration happens at import). */
export const AGENT_COMPACT_THRESHOLD_TYPE = agentCompactThresholdType;

registerTypeDefinition(agentCompactThresholdType);

/** The compactReminder setting's type: `off` or a size in thousands of
 *  tokens — `100K`, or `-100K` counted back from the model's window; a bare
 *  number ("100", "-100") is canonicalized to that form. Invalid input
 *  returns undefined; the gate resets to default. */
export const COMPACT_REMINDER_TYPE: TypeDefinition<string> = {
  id: "compact-reminder-threshold",
  valueType: "string",
  parse: (input) => {
    const text = input.trim();
    if (text.toLowerCase() === "off") return "off";
    const size = /^(-?[1-9]\d*)K?$/i.exec(text);
    return size === null ? undefined : `${size[1]}K`;
  },
  format: (value) => value,
  toInputPrefill: (value) => (value === "off" ? "" : value.replace(/K$/, "")),
  supportsCustomValues: true,
  errorMessage: "Enter a compaction reminder threshold (e.g. 300 or -50)",
};

registerTypeDefinition(COMPACT_REMINDER_TYPE);

export const DEFAULT_CONFIG: Readonly<SessionOwlConfig> = Object.freeze({
  // General
  enabled: true,
  subagentMode: "on-compaction",
  ignoreConflicts: false,
  hideThinking: false,
  defaultModel: NO_MODEL,
  defaultThinkingLevel: NO_MODEL,
  renderMode: DEFAULT_RENDER_MODE,
  agentCompact: DEFAULT_AGENT_COMPACT,
  compactReminder: DEFAULT_COMPACT_REMINDER,
  observerMode: DEFAULT_OBSERVER_MODE,
  builderMode: DEFAULT_BUILDER_MODE,
  selectorMode: DEFAULT_SELECTOR_MODE,
  rootViewTargetNodes: NO_TARGET,
  rootViewStrategy: DEFAULT_ROOT_VIEW_STRATEGY,
  commandResultCap: 50,
  findTimeoutMs: DEFAULT_FIND_TIMEOUT_MS,
  llmCallTimeoutMs: DEFAULT_LLM_CALL_TIMEOUT_MS,
  toolResultTokenBudget: DEFAULT_TOOL_RESULT_TOKEN_BUDGET,
  debugDumpLimit: 0,
  // Observer
  observerModel: NO_MODEL,
  observerThresholdTokens: 4000,
  observerIncludeThinking: true,
  observerToolBlockCapTokens: NO_LIMIT,
  observerMaxTokens: DEFAULT_OBSERVER_MAX_TOKENS,
  observerThinkingLevel: NO_MODEL,
  // Builder
  builderModel: NO_MODEL,
  builderEveryNObservations: 40,
  builderSessionContextThresholdTokens: 200000,
  builderRootViewThreshold: 40000,
  builderSkipWithinBudget: DEFAULT_FAST_PATH,
  maxBuilderPasses: 3,
  builderMaxTokens: DEFAULT_BUILDER_MAX_TOKENS,
  builderThinkingLevel: NO_MODEL,
  // Selector
  selectorModel: NO_MODEL,
  selectorSessionContextThresholdTokens: 200000,
  selectorRootViewThreshold: 20000,
  maxSelectorPasses: 3,
  selectorMaxTokens: DEFAULT_SELECTOR_MAX_TOKENS,
  selectorThinkingLevel: NO_MODEL,
} satisfies SessionOwlConfig);

// ---------------------------------------------------------------------------
// Presets — shared label/value pairs for the enum + ranged knobs.
// ---------------------------------------------------------------------------

const RENDER_MODE_PRESETS: readonly PresetElement[] = [
  ["Selected root", "selected-root"],
  ["Observations root", "observations-root"],
];
const OBSERVER_MODE_PRESETS: readonly PresetElement[] = [
  ["On threshold", "on-threshold"],
  ["On compaction", "on-compaction"],
];
const SUBAGENT_MODE_PRESETS: readonly PresetElement[] = [
  ["Inherited", "inherited"],
  ["Disabled", "disabled"],
  ["On compaction", "on-compaction"],
];
const BUILDER_MODE_PRESETS: readonly PresetElement[] = [
  ["On compaction", "on-compaction"],
  ["Every N observations", "each-N-observations"],
  ["On session context threshold", "on-session-context-threshold"],
  ["On root view threshold", "on-root-view-threshold"],
];
const SELECTOR_MODE_PRESETS: readonly PresetElement[] = [
  ["On compaction", "on-compaction"],
  ["On session context threshold", "on-session-context-threshold"],
];
const ROOT_VIEW_STRATEGY_PRESETS: readonly PresetElement[] = [
  ["Balanced", "balanced"],
  ["By task", "by-task"],
  ["By category", "by-category"],
  ["By recency", "by-recency"],
  ["By importance", "by-importance"],
  ["By topic", "by-topic"],
];
const ROOT_VIEW_TARGET_PRESETS: readonly PresetElement[] = [["No target", NO_TARGET], 20, 40, 80, 160, 320];
const DEBUG_DUMP_LIMIT_PRESETS: readonly PresetElement[] = [0, 10, 50, 200];
const COMMAND_RESULT_CAP_PRESETS: readonly PresetElement[] = [10, 25, 50, 100, ["No limit", NO_LIMIT]];
const FIND_TIMEOUT_PRESETS: readonly PresetElement[] = [
  ["10s", 10_000],
  ["30s", 30_000],
  ["1m", 60_000],
  ["2m", 120_000],
  ["5m", 300_000],
];
const LLM_CALL_TIMEOUT_PRESETS: readonly PresetElement[] = [
  ["10m", 600_000],
  ["20m", 1_200_000],
  ["30m", 1_800_000],
  ["Infinite", NO_LIMIT],
];
const MAX_TOKENS_PRESETS: readonly PresetElement[] = [16384, 32768, 65536, 131072, 262144];
const TOOL_RESULT_TOKEN_BUDGET_PRESETS: readonly PresetElement[] = [2000, 4000, 6000, 8000, 12000];
const OBSERVER_THRESHOLD_PRESETS: readonly PresetElement[] = [
  ["1K", 1000],
  ["2K", 2000],
  ["4K", 4000],
  ["8K", 8000],
  ["16K", 16000],
];
const OBSERVER_TOOL_CAP_PRESETS: readonly PresetElement[] = [100, 200, 400, 800, 1600, ["No limit", NO_LIMIT]];
const BUILDER_EVERY_N_PRESETS: readonly PresetElement[] = [10, 20, 40, 80, 160];
const CONTEXT_THRESHOLD_PRESETS: readonly PresetElement[] = [["200K", 200000]];
const ROOT_VIEW_PRESETS: readonly PresetElement[] = [
  ["10K", 10000],
  ["20K", 20000],
  ["40K", 40000],
  ["80K", 80000],
  ["160K", 160000],
];
const MAX_PASSES_PRESETS: readonly PresetElement[] = [1, 3, 5];
// Thinking-level presets. settings-ui's thinking-level type defaults to the seven
// levels; these override to prepend a null "inherit" option (null = fall through
// to the next tier, mirroring how a null model setting means "use default"). Each
// entry is a full [label, value] pair — the thinking-level type's parse rejects
// bare-string presets (it does not degrade to identity under an empty-presets ctx
// the way the plain string type does), so pairs (which skip parse validation) are
// required.
const THINKING_LEVEL_SESSION_PRESETS: readonly PresetElement[] = [
  ["Session default", NO_MODEL],
  ["off", "off"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
];
const THINKING_LEVEL_INHERIT_PRESETS: readonly PresetElement[] = [
  ["Inherit default", NO_MODEL],
  ["off", "off"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
];

// ---------------------------------------------------------------------------
// SESSION_OWL_SCHEMA — the full settings-ui schema (4 tabs).
// settings-ui owns all validation/clamp/normalize; session-owl does none.
// ---------------------------------------------------------------------------

function setting(id: keyof SessionOwlConfig, over: Omit<SettingSchema, "id">): SettingSchema {
  return { id, ...over };
}

const SETTINGS: readonly SettingSchema[] = [
  // ── General ────────────────────────────────────────────────────────────────
  setting("enabled", {
    label: "Enabled",
    description:
      "Master switch for session-owl. Off = session-owl stops capturing memory and stops adding its compaction summary (the engine's own compaction and other extensions are unaffected).",
    type: "boolean",
    defaultValue: DEFAULT_CONFIG.enabled,
  }),
  setting("subagentMode", {
    label: "Subagent mode",
    description:
      "How session-owl treats subagents. Inherited = the same treatment as the main conversation; " +
      "On compaction = their memory is captured only when the subagent itself compacts " +
      "(small subagents that never compact are skipped entirely); Disabled = session-owl is off " +
      "for subagents. When session-owl is disabled, it is off for subagents as well.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.subagentMode,
    presets: SUBAGENT_MODE_PRESETS,
  }),
  setting("ignoreConflicts", {
    label: "Ignore conflicts",
    description:
      "Register even when a conflicting compaction extension is detected (for deliberate co-runs, e.g. benchmarking).",
    type: "boolean",
    defaultValue: DEFAULT_CONFIG.ignoreConflicts,
  }),
  setting("hideThinking", {
    label: "Hide thinking blocks",
    description:
      "Skip non-redacted thinking blocks in every verbatim render — owl_recall details and excerpts, Observer and Selector input.",
    type: "boolean",
    defaultValue: DEFAULT_CONFIG.hideThinking,
  }),
  setting("defaultModel", {
    label: "Default model",
    description: "One model for all components. Empty = use the current session model.",
    type: "model",
    defaultValue: DEFAULT_CONFIG.defaultModel,
  }),
  setting("defaultThinkingLevel", {
    label: "Default thinking level",
    description:
      "Thinking level for all components. Session default = use the session's thinking level; off = no thinking.",
    type: "thinking-level",
    defaultValue: DEFAULT_CONFIG.defaultThinkingLevel,
    presets: THINKING_LEVEL_SESSION_PRESETS,
  }),
  setting("agentCompact", {
    label: "Agent-initiated compact",
    description:
      "When on, the owl_compact tool is registered and the agent can schedule a compaction at a moment of its choosing, attaching continue notes; on>Nk schedules only above the threshold of Nk tokens. off never registers the tool (a mid-session flip to off leaves it registered but it refuses).",
    type: "agent-compact-threshold",
    defaultValue: DEFAULT_CONFIG.agentCompact,
    presets: [
      ["off", "off"],
      ["on", "on"],
      ["on>75K", "on>75K"],
      ["on>125K", "on>125K"],
      ["on>200K", "on>200K"],
      ["on>500K", "on>500K"],
    ],
  }),
  setting("compactReminder", {
    label: "Compaction reminder",
    description:
      "Session context size at which the agent is asked, once, to schedule a compaction; -50K = 50K before the model's context window is full. off = never.",
    type: "compact-reminder-threshold",
    defaultValue: DEFAULT_CONFIG.compactReminder,
    presets: ["off", "200K", "400K", "600K", "800K", "-200K", "-100K", "-70K", "-50K"],
  }),
  setting("renderMode", {
    label: "Render mode",
    description:
      "What session-owl injects after compaction (the recall commands read the same view). " +
      "Selected root = a focused, task-relevant view the Selector builds; " +
      "Observations root = the root view of the memory graph.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.renderMode,
    presets: RENDER_MODE_PRESETS,
  }),
  setting("observerMode", {
    label: "Observer mode",
    description:
      "When the Observer captures memory. On threshold = throughout the session, after a turn " +
      "once enough new text accumulates; On compaction = all at once, at compaction time only.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.observerMode,
    presets: OBSERVER_MODE_PRESETS,
  }),
  setting("builderMode", {
    label: "Builder mode",
    description:
      "Builder trigger. On compaction (cheapest); Every N observations; On session context threshold; " +
      "On root view threshold.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.builderMode,
    presets: BUILDER_MODE_PRESETS,
  }),
  setting("selectorMode", {
    label: "Selector mode",
    description:
      "Selector trigger (only when render mode is Selected root). On compaction (default) or " +
      "On session context threshold.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.selectorMode,
    presets: SELECTOR_MODE_PRESETS,
  }),
  setting("rootViewTargetNodes", {
    label: "Root view target nodes",
    description:
      "Advice for the Builder and Selector on how many roots to keep. A number = aim for about that many roots — a soft target, the token budget wins. No target = no advice; the agent shapes the root view on its own.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.rootViewTargetNodes,
    min: 1,
    presets: ROOT_VIEW_TARGET_PRESETS,
    supportsCustomValues: true,
  }),
  setting("rootViewStrategy", {
    label: "Root view strategy",
    description:
      "How the Builder and Selector organize roots. Balanced = organize arrivals and consolidate related; By task = one root per task, in order; By category = roots by kind (requests, decisions, code understanding, work state, pitfalls, environment — open list); By recency = granular recent, compact older; By importance = dedicated roots for crit/high; By topic = one root per distinct subject.",
    type: "string",
    defaultValue: DEFAULT_CONFIG.rootViewStrategy,
    presets: ROOT_VIEW_STRATEGY_PRESETS,
  }),
  setting("commandResultCap", {
    label: "Command result cap",
    description: "Max items an owl command shows before a '... +N more' footer. No limit = show all.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.commandResultCap,
    min: 0,
    presets: COMMAND_RESULT_CAP_PRESETS,
  }),
  setting("findTimeoutMs", {
    label: "Find timeout",
    description: "Max duration a find or owl_recall search may run before it is stopped.",
    type: "duration",
    defaultValue: DEFAULT_CONFIG.findTimeoutMs,
    min: 1000,
    presets: FIND_TIMEOUT_PRESETS,
  }),
  setting("llmCallTimeoutMs", {
    label: "LLM call timeout",
    description: "Aborts any Observer, Builder, or Selector LLM call that runs longer than this. Infinite = no limit.",
    type: "duration",
    defaultValue: DEFAULT_CONFIG.llmCallTimeoutMs,
    min: MIN_LLM_CALL_TIMEOUT_MS,
    presets: LLM_CALL_TIMEOUT_PRESETS,
  }),
  setting("toolResultTokenBudget", {
    label: "Tool result token budget",
    description:
      "Max size (in tokens) of a single cat/find/ls/owl_recall result. A larger result shows fewer items or less detail (each item stays whole); reading one observation in full is never cut off.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.toolResultTokenBudget,
    min: MIN_TOOL_RESULT_TOKEN_BUDGET,
    presets: TOOL_RESULT_TOKEN_BUDGET_PRESETS,
  }),
  setting("debugDumpLimit", {
    label: "Debug dump limit",
    description:
      "Maximum per-stage dump files kept under <harnessDir>/session-owl/dumps/<project>/ (0 = no dumps). Each dump captures what an Observer/Builder/Selector LLM run saw (system prompt, tools, per-call input) and produced (thinking, text, tool calls, results), in the tagged memory format.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.debugDumpLimit,
    min: 0,
    presets: DEBUG_DUMP_LIMIT_PRESETS,
  }),

  // ── Observer ───────────────────────────────────────────────────────────────
  setting("observerModel", {
    label: "Observer model",
    description: "Overrides the default model for the Observer.",
    type: "model",
    defaultValue: DEFAULT_CONFIG.observerModel,
  }),
  setting("observerThresholdTokens", {
    label: "Observer threshold tokens",
    description: "On-threshold gate: emit a batch when accumulated unobserved tokens (chars/4) reach this.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.observerThresholdTokens,
    min: 1,
    presets: OBSERVER_THRESHOLD_PRESETS,
  }),
  setting("observerIncludeThinking", {
    label: "Include thinking",
    description: "Include non-redacted thinking blocks in rendered chunks (redacted always skipped).",
    type: "boolean",
    defaultValue: DEFAULT_CONFIG.observerIncludeThinking,
  }),
  setting("observerToolBlockCapTokens", {
    label: "Observer tool block cap tokens",
    description:
      "When capturing tool calls and results, trim each block to this many tokens (keeping the start and end). No limit = keep the whole block.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.observerToolBlockCapTokens,
    min: 0,
    presets: OBSERVER_TOOL_CAP_PRESETS,
  }),
  setting("observerMaxTokens", {
    label: "Observer max tokens",
    description: "Maximum output tokens per Observer LLM call.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.observerMaxTokens,
    min: MIN_MAX_TOKENS,
    presets: MAX_TOKENS_PRESETS,
  }),
  setting("observerThinkingLevel", {
    label: "Observer thinking level",
    description: "Thinking level for the Observer. Inherit default = use Default thinking level; off = no thinking.",
    type: "thinking-level",
    defaultValue: DEFAULT_CONFIG.observerThinkingLevel,
    presets: THINKING_LEVEL_INHERIT_PRESETS,
  }),

  // ── Builder ────────────────────────────────────────────────────────────────
  setting("builderModel", {
    label: "Builder model",
    description: "Overrides the default model for the Builder.",
    type: "model",
    defaultValue: DEFAULT_CONFIG.builderModel,
  }),
  setting("builderEveryNObservations", {
    label: "Builder every N observations",
    description: "N for the Every N observations builder mode.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.builderEveryNObservations,
    min: 1,
    presets: BUILDER_EVERY_N_PRESETS,
  }),
  setting("builderSessionContextThresholdTokens", {
    label: "Builder session context threshold tokens",
    description: "Threshold for the On session context threshold builder mode.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.builderSessionContextThresholdTokens,
    min: 1,
    presets: CONTEXT_THRESHOLD_PRESETS,
  }),
  setting("builderRootViewThreshold", {
    label: "Builder root view threshold",
    description:
      "Target size (in tokens) for the root view of the memory graph. " +
      "Also: the trigger for On root view threshold mode, and the budget builderSkipWithinBudget checks.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.builderRootViewThreshold,
    min: 1,
    presets: ROOT_VIEW_PRESETS,
  }),
  setting("builderSkipWithinBudget", {
    label: "Skip when within budget",
    description:
      "After the Observer's compaction catch-up only: skip the final Builder run when the root view is within budget. " +
      "Mid-catch-up and background Builder runs are never skipped. " +
      "With Every N observations, also run the Builder when the root view reaches the threshold — it keeps the budget this skip relies on. " +
      "Off = the Builder always runs at least once.",
    type: "boolean",
    defaultValue: DEFAULT_CONFIG.builderSkipWithinBudget,
  }),
  setting("maxBuilderPasses", {
    label: "Max builder passes",
    description: "Max passes per Builder run.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.maxBuilderPasses,
    min: 1,
    presets: MAX_PASSES_PRESETS,
  }),
  setting("builderMaxTokens", {
    label: "Builder max tokens",
    description: "Maximum output tokens per Builder LLM call.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.builderMaxTokens,
    min: MIN_MAX_TOKENS,
    presets: MAX_TOKENS_PRESETS,
  }),
  setting("builderThinkingLevel", {
    label: "Builder thinking level",
    description: "Thinking level for the Builder. Inherit default = use Default thinking level; off = no thinking.",
    type: "thinking-level",
    defaultValue: DEFAULT_CONFIG.builderThinkingLevel,
    presets: THINKING_LEVEL_INHERIT_PRESETS,
  }),

  // ── Selector ───────────────────────────────────────────────────────────────
  setting("selectorModel", {
    label: "Selector model",
    description: "Overrides the default model for the Selector.",
    type: "model",
    defaultValue: DEFAULT_CONFIG.selectorModel,
  }),
  setting("selectorSessionContextThresholdTokens", {
    label: "Selector session context threshold tokens",
    description: "Threshold for the On session context threshold selector mode (separate from the Builder's).",
    type: "number",
    defaultValue: DEFAULT_CONFIG.selectorSessionContextThresholdTokens,
    min: 1,
    presets: CONTEXT_THRESHOLD_PRESETS,
  }),
  setting("selectorRootViewThreshold", {
    label: "Selector root view threshold",
    description: "Target size (in tokens) for the root view of the selected tree.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.selectorRootViewThreshold,
    min: 1,
    presets: ROOT_VIEW_PRESETS,
  }),
  setting("maxSelectorPasses", {
    label: "Max selector passes",
    description: "Max passes per Selector run.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.maxSelectorPasses,
    min: 1,
    presets: MAX_PASSES_PRESETS,
  }),
  setting("selectorMaxTokens", {
    label: "Selector max tokens",
    description: "Maximum output tokens per Selector LLM call.",
    type: "number",
    defaultValue: DEFAULT_CONFIG.selectorMaxTokens,
    min: MIN_MAX_TOKENS,
    presets: MAX_TOKENS_PRESETS,
  }),
  setting("selectorThinkingLevel", {
    label: "Selector thinking level",
    description: "Thinking level for the Selector. Inherit default = use Default thinking level; off = no thinking.",
    type: "thinking-level",
    defaultValue: DEFAULT_CONFIG.selectorThinkingLevel,
    presets: THINKING_LEVEL_INHERIT_PRESETS,
  }),
];

const TABS: readonly SettingsTabSchema[] = [
  {
    label: "General",
    settingIds: [
      "enabled",
      "subagentMode",
      "ignoreConflicts",
      "hideThinking",
      "defaultModel",
      "defaultThinkingLevel",
      "renderMode",
      "agentCompact",
      "compactReminder",
      "observerMode",
      "builderMode",
      "selectorMode",
      "rootViewTargetNodes",
      "rootViewStrategy",
      "commandResultCap",
      "findTimeoutMs",
      "llmCallTimeoutMs",
      "toolResultTokenBudget",
      "debugDumpLimit",
    ],
  },
  {
    label: "Observer",
    settingIds: [
      "observerModel",
      "observerThresholdTokens",
      "observerIncludeThinking",
      "observerToolBlockCapTokens",
      "observerMaxTokens",
      "observerThinkingLevel",
    ],
  },
  {
    label: "Builder",
    settingIds: [
      "builderModel",
      "builderEveryNObservations",
      "builderSessionContextThresholdTokens",
      "builderRootViewThreshold",
      "builderSkipWithinBudget",
      "maxBuilderPasses",
      "builderMaxTokens",
      "builderThinkingLevel",
    ],
  },
  {
    label: "Selector",
    settingIds: [
      "selectorModel",
      "selectorSessionContextThresholdTokens",
      "selectorRootViewThreshold",
      "maxSelectorPasses",
      "selectorMaxTokens",
      "selectorThinkingLevel",
    ],
  },
];

const { globalPath, projectPath } = settingsFilePaths("avtc-pi-session-owl");

export const SESSION_OWL_SCHEMA: SettingsSchema = {
  settings: [...SETTINGS],
  tabs: [...TABS],
  globalPath,
  projectPath,
};

// ---------------------------------------------------------------------------
// Handle ownership + live read
// ---------------------------------------------------------------------------

/** The runtime settings-ui handle carries `loadSettingsIntoMemory` (avtc-pi-settings-ui
 *  factory.ts returns it), but the public `SettingsHandle` type omits it (loading is "internal").
 *  `reloadSessionOwlConfig` needs it, so widen the handle with this structural member. */
type ReloadableSettingsHandle = SettingsHandle<SessionOwlConfig> & {
  loadSettingsIntoMemory(cwd?: string, globalDir?: string): void;
};

let handle: SettingsHandle<SessionOwlConfig> | undefined;

/** Test-only override for the settings read (the repo DI/mock pattern): when set,
 *  getSessionOwlSettings returns this instead of the real handle. Cleared by
 *  _resetGetSessionOwlSettings. */
let _getSettingsOverride: (() => SessionOwlConfig) | null = null;

/** Test-only: inject a mock settings source (pass `null` to restore the real handle). */
export function _setGetSessionOwlSettings(fn: (() => SessionOwlConfig) | null): void {
  _getSettingsOverride = fn;
}

/** Test-only: clear the mock override (restore real-handle reads). */
export function _resetGetSessionOwlSettings(): void {
  _getSettingsOverride = null;
}

/** Test-only: clear BOTH the override AND the module handle (full reset back to the
 *  pre-init state — getSessionOwlSettings returns DEFAULT_CONFIG). Use this in a
 *  file-level afterAll so the handle (set by initSessionOwlSettings) does not
 *  leak across test files under isolate:false. */
export function _resetSessionOwlSettingsHandle(): void {
  _getSettingsOverride = null;
  handle = undefined;
}

const REGISTRATION_OPTIONS: RegisterSettingsOptions = {
  commandName: "owl:settings",
  title: "SessionOwl Settings",
  titleRight: "avtc-pi-session-owl",
  storageLevels: ["session", "project", "global"],
  envVar: "PI_SETTINGS_SESSION_OWL",
};

/** Register the settings command + tabbed modal once (from activate); stores the handle.
 * The onAfterChange (null for none) is the settings modal's per-edit hook (fired after
 * updateSetting persists) — session-owl uses it to refresh the widget so a live
 * gate flip (enabled / ignoreConflicts) is reflected in the pause line instantly. */
export function initSessionOwlSettings(
  pi: ExtensionAPI,
  onAfterChange: ((id: string, newValue: unknown) => void) | null,
): SettingsHandle<SessionOwlConfig> {
  handle = registerFn<SessionOwlConfig>(
    pi,
    SESSION_OWL_SCHEMA,
    onAfterChange ? { ...REGISTRATION_OPTIONS, onAfterChange } : REGISTRATION_OPTIONS,
  );
  return handle;
}

/** session-owl subagent policy (self-applied): in a subagent child session — marked by
 *  PI_SUBAGENT_PARENT_PID, set by avtc-pi-subagent on every spawn (fresh and fork,
 *  nested included) — the config's own `subagentMode` decides the child's effective
 *  behavior:
 *    disabled      → the child owl instance is fully off (no capture, no takeover)
 *    on-compaction → the child's memory is captured only if/when the child itself
 *                    compacts (the compaction catch-up owns it)
 *    inherited     → untouched (the child gets the parent's settings verbatim)
 *  Applied to the EFFECTIVE config in-memory: the inherited PI_SETTINGS_SESSION_OWL
 *  env blob cascades verbatim (nobody rewrites it at spawn; the policy
 *  self-applies here, next to the schema it reads). */
function applySubagentPolicy(config: SessionOwlConfig): SessionOwlConfig {
  // pi runs under Node (`process` exists); the Claude hooks sandbox may not
  // expose it — the read degrades to the root-session no-op there
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.PI_SUBAGENT_PARENT_PID === undefined) return config;
  if (config.subagentMode === "disabled") return { ...config, enabled: false };
  if (config.subagentMode === "on-compaction") return { ...config, observerMode: "on-compaction" };
  return config;
}

/** Live config read — every entry point calls this at trigger time (NOT cached at session start).
 *  Test override takes precedence; otherwise the real handle when initialized, or the frozen
 *  DEFAULT_CONFIG before init (early callers never crash). The subagent policy self-applies
 *  on top (see applySubagentPolicy — a no-op in the root session). */
export function getSessionOwlSettings(): SessionOwlConfig {
  const base = _getSettingsOverride ? _getSettingsOverride() : handle ? handle.getSettings() : DEFAULT_CONFIG;
  return applySubagentPolicy(base);
}

/** Re-read settings from env (PI_SETTINGS_SESSION_OWL) first, then files — refreshes the
 *  in-memory cache. Lets a host (e.g. avtc-pi-bench-compact) reconfigure session-owl LIVE
 *  without ctx.reload() (which invalidates the command ctx). No-op before initSessionOwlSettings
 *  (handle undefined — nothing to reload). */
export function reloadSessionOwlConfig(): void {
  (handle as ReloadableSettingsHandle | undefined)?.loadSettingsIntoMemory(
    RELOAD_USE_DEFAULT_CWD,
    RELOAD_KEEP_GLOBAL_DIR,
  );
}
