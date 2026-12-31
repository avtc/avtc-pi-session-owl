// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TypeContext } from "avtc-pi-settings-ui";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentCompactValue } from "../../src/compaction/agent-compact-core.js";
import { parseCompactReminder } from "../../src/compaction/compact-reminder.js";
import type { SessionOwlConfig } from "../../src/config/schema.js";
import {
  _resetGetSessionOwlSettings,
  _resetSessionOwlSettingsHandle,
  _setGetSessionOwlSettings,
  _setRegisterSettingsCommand,
  AGENT_COMPACT_THRESHOLD_TYPE,
  COMPACT_REMINDER_TYPE,
  DEFAULT_CONFIG,
  getSessionOwlSettings,
  initSessionOwlSettings,
  reloadSessionOwlConfig,
  SESSION_OWL_SCHEMA,
} from "../../src/config/schema.js";
import { ImportanceSchema, NodeStateSchema } from "../../src/schema.js";
import { IMPORTANCE_VALUES, NODE_STATE_VALUES } from "../../src/types.js";

// Inject a fake registerSettingsCommand via the schema.ts seam (NOT vi.mock of
// avtc-pi-settings-ui — under isolate:false a module mock of that dep races
// against the many test files that import schema.ts loading the REAL module,
// causing flaky clobbering). The fake handle returns a sentinel config (enabled
// flipped) so the "after init" test proves getSessionOwlSettings reads the handle.
const LIVE_AFTER_INIT = { enabled: false, commandResultCap: 25 } as const;
// A vi.fn typed as the real registerSettingsCommand signature; the body returns
// a fake handle. Used via _setRegisterSettingsCommand (cast at the call site).
const registerSpy = vi.fn((_pi: ExtensionAPI, _schema: unknown, opts: unknown) => ({
  getSettings: () => LIVE_AFTER_INIT,
  updateSetting: () => {},
  storageLevels: (opts as { storageLevels?: string[] })?.storageLevels ?? ["session", "project", "global"],
})) as unknown as typeof import("avtc-pi-settings-ui").registerSettingsCommand & {
  mock: ReturnType<typeof vi.fn>["mock"];
};

beforeAll(() => _setRegisterSettingsCommand(registerSpy));
afterAll(() => _setRegisterSettingsCommand(null));

const EXPECTED_IDS = [
  // General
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
  // Observer
  "observerModel",
  "observerThresholdTokens",
  "observerIncludeThinking",
  "observerToolBlockCapTokens",
  "observerMaxTokens",
  "observerThinkingLevel",
  // Builder
  "builderModel",
  "builderEveryNObservations",
  "builderSessionContextThresholdTokens",
  "builderRootViewThreshold",
  "builderSkipWithinBudget",
  "maxBuilderPasses",
  "builderMaxTokens",
  "builderThinkingLevel",
  // Selector
  "selectorModel",
  "selectorSessionContextThresholdTokens",
  "selectorRootViewThreshold",
  "maxSelectorPasses",
  "selectorMaxTokens",
  "selectorThinkingLevel",
] as const;

// File-level teardown: clear the module handle (set by initSessionOwlSettings in the
// initialized describe) so it does NOT leak into other test files under isolate:false
// (getSessionOwlSettings would otherwise return the mock handle, not DEFAULT_CONFIG).
afterAll(() => _resetSessionOwlSettingsHandle());

describe("SESSION_OWL_SCHEMA", () => {
  it("declares every expected setting id", () => {
    const ids = SESSION_OWL_SCHEMA.settings.map((s) => s.id);
    for (const id of EXPECTED_IDS) {
      expect(ids, `missing setting id: ${id}`).toContain(id);
    }
    expect(new Set(ids).size, "no duplicate ids").toBe(ids.length);
    expect(ids.length, "no unexpected ids").toBe(EXPECTED_IDS.length);
  });

  it("every setting has a label and a defaultValue", () => {
    for (const s of SESSION_OWL_SCHEMA.settings) {
      expect(s.label, `${s.id} needs a label`).toBeTruthy();
      expect(s, `${s.id} needs a defaultValue`).toHaveProperty("defaultValue");
    }
  });

  it("every tab references only existing setting ids", () => {
    const ids = new Set(SESSION_OWL_SCHEMA.settings.map((s) => s.id));
    for (const tab of SESSION_OWL_SCHEMA.tabs) {
      expect(tab.label, "tab needs a label").toBeTruthy();
      expect(tab.settingIds.length, `tab '${tab.label}' is empty`).toBeGreaterThan(0);
      for (const id of tab.settingIds) {
        expect(ids.has(id), `tab '${tab.label}' references unknown id '${id}'`).toBe(true);
      }
    }
  });

  it("places Subagent mode right after Enabled, with the pinned wording", () => {
    const general = SESSION_OWL_SCHEMA.tabs.find((t) => t.label === "General");
    expect(general?.settingIds.slice(0, 2)).toEqual(["enabled", "subagentMode"]);
    const knob = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "subagentMode");
    expect(knob?.label).toBe("Subagent mode");
    expect(knob?.description).toBe(
      "How session-owl treats subagents. Inherited = the same treatment as the main conversation; " +
        "On compaction = their memory is captured only when the subagent itself compacts " +
        "(small subagents that never compact are skipped entirely); Disabled = session-owl is off " +
        "for subagents. When session-owl is disabled, it is off for subagents as well.",
    );
    expect(knob?.type).toBe("string");
    expect(knob?.defaultValue).toBe("on-compaction");
    expect(knob?.presets).toEqual([
      ["Inherited", "inherited"],
      ["Disabled", "disabled"],
      ["On compaction", "on-compaction"],
    ]);
  });

  it("every setting id is covered by exactly one tab", () => {
    const tabbed: Record<string, number> = {};
    for (const tab of SESSION_OWL_SCHEMA.tabs) {
      for (const id of tab.settingIds) {
        tabbed[id] = (tabbed[id] ?? 0) + 1;
      }
    }
    for (const id of SESSION_OWL_SCHEMA.settings.map((s) => s.id)) {
      expect(tabbed[id] ?? 0, `${id} must appear in exactly one tab`).toBe(1);
    }
  });

  it("declares four tabs General/Observer/Builder/Selector", () => {
    const labels = SESSION_OWL_SCHEMA.tabs.map((t) => t.label);
    expect(labels).toEqual(["General", "Observer", "Builder", "Selector"]);
  });

  // A null preset element (bare or in a [label, value] pair) is the "no limit" /
  // "no target" option — several number knobs carry one.
  const hasNullPreset = (presets: unknown): boolean =>
    Array.isArray(presets) &&
    presets.some((el) => el === null || (Array.isArray(el) && el.length === 2 && el[1] === null));

  it("allows null on commandResultCap and observerToolBlockCapTokens (the 'no limit' presets)", () => {
    // Presets may mix bare values and [label, value] pairs; a null element (bare or in a pair)
    // is the "no limit" / "no truncation" option.
    const cap = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "commandResultCap");
    expect(cap?.type).toBe("number");
    expect(hasNullPreset(cap?.presets), "commandResultCap needs a null preset").toBe(true);

    const toolCap = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "observerToolBlockCapTokens");
    expect(hasNullPreset(toolCap?.presets), "observerToolBlockCapTokens needs a null preset").toBe(true);
  });

  it("declares the root-view shape knobs' presets (null pair, custom values, six strategies)", () => {
    const target = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "rootViewTargetNodes");
    expect(target?.type).toBe("number");
    expect(target?.min).toBe(1);
    expect((target as { supportsCustomValues?: boolean } | undefined)?.supportsCustomValues).toBe(true);
    expect(hasNullPreset(target?.presets), "rootViewTargetNodes needs a null preset").toBe(true);

    const strategy = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "rootViewStrategy");
    expect(strategy?.type).toBe("string");
    const values = ((strategy?.presets ?? []) as readonly (readonly [string, string])[]).map((p) => p[1]);
    expect(values).toEqual(["balanced", "by-task", "by-category", "by-recency", "by-importance", "by-topic"]);
  });

  it("declares debugDumpLimit's presets (off by default, growing windows)", () => {
    const dump = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "debugDumpLimit");
    expect(dump?.type).toBe("number");
    expect(dump?.min).toBe(0);
    expect(dump?.presets).toEqual([0, 10, 50, 200]);
    expect(dump?.defaultValue).toBe(0);
  });

  it("declares the correct `type` for every setting", () => {
    const expectedType: Record<string, string> = {
      enabled: "boolean",
      subagentMode: "string",
      ignoreConflicts: "boolean",
      hideThinking: "boolean",
      defaultModel: "model",
      defaultThinkingLevel: "thinking-level",
      renderMode: "string",
      agentCompact: "agent-compact-threshold",
      compactReminder: "compact-reminder-threshold",
      observerMode: "string",
      builderMode: "string",
      selectorMode: "string",
      rootViewTargetNodes: "number",
      rootViewStrategy: "string",
      commandResultCap: "number",
      findTimeoutMs: "duration",
      llmCallTimeoutMs: "duration",
      toolResultTokenBudget: "number",
      debugDumpLimit: "number",
      observerModel: "model",
      observerThresholdTokens: "number",
      observerIncludeThinking: "boolean",
      observerToolBlockCapTokens: "number",
      observerMaxTokens: "number",
      observerThinkingLevel: "thinking-level",
      builderModel: "model",
      builderEveryNObservations: "number",
      builderSessionContextThresholdTokens: "number",
      builderRootViewThreshold: "number",
      builderSkipWithinBudget: "boolean",
      maxBuilderPasses: "number",
      builderMaxTokens: "number",
      builderThinkingLevel: "thinking-level",
      selectorModel: "model",
      selectorSessionContextThresholdTokens: "number",
      selectorRootViewThreshold: "number",
      maxSelectorPasses: "number",
      selectorMaxTokens: "number",
      selectorThinkingLevel: "thinking-level",
    };
    for (const s of SESSION_OWL_SCHEMA.settings) {
      expect(s.type, `${s.id} type`).toBe(expectedType[s.id]);
    }
  });

  it("declares `min` on the numeric knobs that need a floor", () => {
    // Every numeric setting has min >= 1 (counts/thresholds are positive). commandResultCap and
    // observerToolBlockCapTokens allow 0 via min:0 (capped at 0 = effectively no work, still valid).
    const numeric = SESSION_OWL_SCHEMA.settings.filter((s) => s.type === "number");
    expect(numeric.length, "sanity: numeric settings exist").toBeGreaterThan(0);
    for (const s of numeric) {
      expect(typeof s.min, `${s.id} needs a numeric min`).toBe("number");
    }
    // commandResultCap and observerToolBlockCapTokens floor at 0; the rest floor at 1.
    const cap = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "commandResultCap");
    expect(cap?.min).toBe(0);
    const toolCap = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "observerToolBlockCapTokens");
    expect(toolCap?.min).toBe(0);
  });
});

describe("DEFAULT_CONFIG parity with schema defaults", () => {
  it("matches every schema defaultValue exactly", () => {
    for (const s of SESSION_OWL_SCHEMA.settings) {
      const key = s.id as keyof SessionOwlConfig;
      expect(DEFAULT_CONFIG[key], `DEFAULT_CONFIG.${s.id}`).toStrictEqual(s.defaultValue);
    }
  });

  it("covers every SessionOwlConfig key", () => {
    const schemaKeys = new Set(SESSION_OWL_SCHEMA.settings.map((s) => s.id));
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      expect(schemaKeys.has(key), `DEFAULT_CONFIG has key not in schema: ${key}`).toBe(true);
    }
  });

  it("is frozen (callers can't mutate the shared default)", () => {
    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
  });

  it("has the documented default profile", () => {
    expect(DEFAULT_CONFIG.enabled).toBe(true);
    expect(DEFAULT_CONFIG.subagentMode).toBe("on-compaction");
    expect(DEFAULT_CONFIG.observerMode).toBe("on-threshold");
    expect(DEFAULT_CONFIG.builderMode).toBe("each-N-observations");
    expect(DEFAULT_CONFIG.selectorMode).toBe("on-compaction");
    expect(DEFAULT_CONFIG.renderMode).toBe("observations-root");
    expect(DEFAULT_CONFIG.rootViewTargetNodes).toBeNull();
    expect(DEFAULT_CONFIG.rootViewStrategy).toBe("balanced");
    expect(DEFAULT_CONFIG.observerIncludeThinking).toBe(true);
    expect(DEFAULT_CONFIG.observerToolBlockCapTokens).toBeNull();
    expect(DEFAULT_CONFIG.builderSkipWithinBudget).toBe(true);
    expect(DEFAULT_CONFIG.observerMaxTokens).toBe(16384);
    expect(DEFAULT_CONFIG.builderMaxTokens).toBe(32768);
    expect(DEFAULT_CONFIG.selectorMaxTokens).toBe(65536);
    expect(DEFAULT_CONFIG.llmCallTimeoutMs).toBe(1_200_000);
  });

  it("offers 10m/20m/30m/Infinite LLM call timeout presets (no 3m)", () => {
    const s = SESSION_OWL_SCHEMA.settings.find((x) => x.id === "llmCallTimeoutMs");
    const labels = ((s?.presets ?? []) as readonly (readonly [string, number | null])[]).map((p) => p[0]);
    expect(labels).toEqual(["10m", "20m", "30m", "Infinite"]);
  });
});

describe("getSessionOwlSettings — before init", () => {
  // Ensure the handle is undefined when this runs, even if another test file set
  // it earlier (isolate:false shares module state).
  beforeAll(() => _resetSessionOwlSettingsHandle());
  it("returns DEFAULT_CONFIG before init (no crash for early callers)", () => {
    // Runs first (this describe precedes the initialized one); module-level handle is undefined.
    expect(getSessionOwlSettings()).toStrictEqual(DEFAULT_CONFIG);
  });
});

describe("getSessionOwlSettings — initialized", () => {
  const fakePi = {} as ExtensionAPI;
  // Each test initializes its own handle read (init is idempotent via the spy; at(-1) is current).
  beforeEach(() => initSessionOwlSettings(fakePi, null));
  afterEach(() => _resetGetSessionOwlSettings());

  it("initSessionOwlSettings registers the /owl:settings command with the documented options", () => {
    const spy = registerSpy;
    expect(spy).toHaveBeenCalled();
    const [piArg, schemaArg, optsArg] = spy.mock.calls.at(-1) ?? [];
    expect(piArg).toBe(fakePi);
    expect(schemaArg).toBe(SESSION_OWL_SCHEMA);
    expect(optsArg).toMatchObject({
      commandName: "owl:settings",
      title: "SessionOwl Settings",
      titleRight: "avtc-pi-session-owl",
      storageLevels: ["session", "project", "global"],
      envVar: "PI_SETTINGS_SESSION_OWL",
    });
  });

  it("returns the handle's live getSettings() after init", () => {
    const cfg = getSessionOwlSettings();
    // The mock handle yields LIVE_AFTER_INIT (enabled:false, distinct from default true).
    expect(cfg.enabled).toBe(false);
    expect(cfg.commandResultCap).toBe(25);
  });

  it("_setGetSessionOwlSettings overrides the read (the repo DI/mock pattern)", () => {
    const injected: SessionOwlConfig = { ...DEFAULT_CONFIG, enabled: false, maxBuilderPasses: 1 };
    _setGetSessionOwlSettings(() => injected);
    expect(getSessionOwlSettings()).toBe(injected);
  });

  it("_resetGetSessionOwlSettings restores the real-handle read", () => {
    const injected: SessionOwlConfig = { ...DEFAULT_CONFIG, enabled: false };
    _setGetSessionOwlSettings(() => injected);
    _resetGetSessionOwlSettings();
    // Override cleared -> falls through to the handle (set by beforeEach) -> LIVE_AFTER_INIT.
    expect(getSessionOwlSettings().enabled).toBe(false);
    expect(getSessionOwlSettings().commandResultCap).toBe(25);
  });
});

describe("tool schemas derive from canonical types (no drift)", () => {
  it("ImportanceSchema enum equals IMPORTANCE_VALUES", () => {
    expect([...(ImportanceSchema as { enum: string[] }).enum]).toEqual([...IMPORTANCE_VALUES]);
  });

  it("NodeStateSchema enum equals NODE_STATE_VALUES", () => {
    expect([...(NodeStateSchema as { enum: string[] }).enum]).toEqual([...NODE_STATE_VALUES]);
  });
});

describe("agent-compact-threshold type (agentCompact's custom settings type)", () => {
  const typeDef = AGENT_COMPACT_THRESHOLD_TYPE;
  const ctx: TypeContext = {
    presets: [
      ["off", "off"],
      ["on", "on"],
    ],
  };

  it("is registered with custom-value support", () => {
    expect(typeDef.id).toBe("agent-compact-threshold");
    expect(typeDef.supportsCustomValues).toBe(true);
    expect(typeDef.valueType).toBe("string");
  });

  it("passes the off/on presets through", () => {
    expect(typeDef.parse("off", ctx)).toBe("off");
    expect(typeDef.parse("on", ctx)).toBe("on");
  });

  it("accepts canonical thresholds and canonicalizes free input", () => {
    expect(typeDef.parse("on>40K", ctx)).toBe("on>40K");
    expect(typeDef.parse("on>40k", ctx)).toBe("on>40K");
    expect(typeDef.parse(" 40 ", ctx)).toBe("on>40K");
    expect(typeDef.parse("300", ctx)).toBe("on>300K");
  });

  it("rejects invalid and foreign-vocabulary input", () => {
    expect(typeDef.parse("0", ctx)).toBeUndefined();
    expect(typeDef.parse("abc", ctx)).toBeUndefined();
    expect(typeDef.parse("", ctx)).toBeUndefined();
    expect(typeDef.parse("compact>40K", ctx)).toBeUndefined();
    expect(typeDef.parse("none", ctx)).toBeUndefined();
  });

  it("passes the declared preset rungs through", () => {
    for (const rung of ["on>75K", "on>125K", "on>200K", "on>500K"]) {
      expect(typeDef.parse(rung, ctx)).toBe(rung);
    }
  });

  it("prefills the custom input with the bare threshold number", () => {
    expect(typeDef.toInputPrefill?.("on>40K", ctx)).toBe("40");
    expect(typeDef.toInputPrefill?.("on", ctx)).toBe("");
  });

  it("declares the off/on/threshold preset ladder on the setting", () => {
    const row = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "agentCompact");
    expect(row?.presets).toEqual([
      ["off", "off"],
      ["on", "on"],
      ["on>75K", "on>75K"],
      ["on>125K", "on>125K"],
      ["on>200K", "on>200K"],
      ["on>500K", "on>500K"],
    ]);
  });

  it("keeps every produced value parseable by parseAgentCompactValue", () => {
    for (const input of ["off", "on", "on>40K", "40", "on>125K"]) {
      const parsed = typeDef.parse(input, ctx);
      expect(parsed).toBeDefined();
      const setting = parseAgentCompactValue(parsed as string);
      expect(setting.mode).toBe(input === "off" ? "off" : "on");
      const expected = /^on>(\d+)K$/i.exec(parsed as string);
      expect(setting.thresholdK).toBe(expected !== null ? Number.parseInt(expected[1] as string, 10) : null);
    }
  });
});

describe("compact-reminder-threshold type (compactReminder's custom settings type)", () => {
  const typeDef = COMPACT_REMINDER_TYPE;
  const ctx: TypeContext = { presets: [["off", "off"]] };

  it("reads a typed number as thousands of tokens", () => {
    expect(typeDef.parse("100", ctx)).toBe("100K");
    expect(typeDef.parse(" 350k ", ctx)).toBe("350K");
    expect(typeDef.parse("off", ctx)).toBe("off");
    expect(typeDef.parse("-70", ctx)).toBe("-70K");
    expect(typeDef.parse("-120k", ctx)).toBe("-120K");
    for (const input of ["0", "-0", "", "abc", "--5", "1.5"]) expect(typeDef.parse(input, ctx)).toBeUndefined();
  });

  it("prefills the custom input with the bare number", () => {
    expect(typeDef.toInputPrefill?.("350K", ctx)).toBe("350");
    expect(typeDef.toInputPrefill?.("-70K", ctx)).toBe("-70");
    expect(typeDef.toInputPrefill?.("off", ctx)).toBe("");
  });

  it("the setting ships -70K, and every preset is one the reminder understands", () => {
    const row = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "compactReminder");
    expect(row?.defaultValue).toBe("-70K");
    const presets = ["off", "200K", "400K", "600K", "800K", "-200K", "-100K", "-70K", "-50K"];
    expect(row?.presets).toEqual(presets);
    for (const preset of presets) {
      expect(typeDef.parse(preset, ctx)).toBe(preset);
      expect(parseCompactReminder(preset) === null).toBe(preset === "off");
    }
  });
});

describe("reloadSessionOwlConfig", () => {
  // Dedicated fake handle tracking loadSettingsIntoMemory (the settings-ui refresh call).
  const loadSettingsIntoMemory = vi.fn();
  const reloadRegisterSpy = vi.fn((_pi: ExtensionAPI, _schema: unknown, _opts: unknown) => ({
    getSettings: () => DEFAULT_CONFIG,
    updateSetting: () => {},
    loadSettingsIntoMemory,
    storageLevels: ["session", "project", "global"],
  })) as unknown as typeof import("avtc-pi-settings-ui").registerSettingsCommand & {
    mock: ReturnType<typeof vi.fn>["mock"];
  };

  beforeAll(() => _setRegisterSettingsCommand(reloadRegisterSpy));
  afterAll(() => {
    _setRegisterSettingsCommand(null);
    _resetSessionOwlSettingsHandle();
  });

  beforeEach(() => {
    loadSettingsIntoMemory.mockReset();
    _resetSessionOwlSettingsHandle();
  });

  it("is a no-op before initSessionOwlSettings (handle undefined — no throw)", () => {
    // handle is undefined here (cleared in beforeEach)
    expect(() => reloadSessionOwlConfig()).not.toThrow();
    expect(loadSettingsIntoMemory).not.toHaveBeenCalled();
  });

  it("calls the handle's loadSettingsIntoMemory(undefined, undefined) after init", () => {
    initSessionOwlSettings({} as ExtensionAPI, null);
    reloadSessionOwlConfig();
    expect(loadSettingsIntoMemory).toHaveBeenCalledTimes(1);
    expect(loadSettingsIntoMemory).toHaveBeenCalledWith(undefined, undefined);
  });
});
