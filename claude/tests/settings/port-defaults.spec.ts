// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The port's background-model default: the shared Default-model knob ships
// pre-set to `haiku` through the port schema composite (the vendored schema
// stays byte-identical — its default stays null), the pre-init settings
// fallback derives from the same composite, and an explicit "Session
// default" (null) persists as a value so the revert to the session model
// survives reloads. Red first — withPortDefaults / PORT_DEFAULTS_CONFIG do
// not exist yet.

import { describe, expect, test } from "vitest";
import {
  createSettingsExtension,
  registerTypeDefinition,
} from "../../../node_modules/avtc-claude-settings-ui/dist/index.js";
import {
  AGENT_COMPACT_THRESHOLD_TYPE,
  COMPACT_REMINDER_TYPE,
  SESSION_OWL_SCHEMA,
  type SessionOwlConfig,
} from "../../core/src/config/schema.js";

// The custom compaction types register at schema-import into that import's
// settings-lib instance; this spec drives the lib through its own literal-path
// instance, so re-register there (idempotent either way).
registerTypeDefinition(AGENT_COMPACT_THRESHOLD_TYPE);
registerTypeDefinition(COMPACT_REMINDER_TYPE);

import { OWL_CLAUDE_SCHEMA, PORT_DEFAULTS_CONFIG } from "../../host/settings/consumer.js";
import {
  PORT_DEFAULT_MODEL,
  PORT_DEFAULT_THINKING_LEVEL,
  withPortDefaults,
  withPortFields,
} from "../../host/settings/port-fields.js";
import { stageModelFromSettings } from "../../host/stage/agents.js";

function memFs(files: Record<string, string> = {}) {
  const store = new Map(Object.entries(files));
  return {
    read: async (p: string) => store.get(p) ?? null,
    write: async (p: string, c: string) => void store.set(p, c),
    exists: async (p: string) => store.has(p),
    dump: () => Object.fromEntries(store),
  };
}

function memEnv(vars: Record<string, string> = {}) {
  const store = new Map(Object.entries(vars));
  return {
    get: (n: string) => store.get(n),
    set: (n: string, v: string) => void store.set(n, v),
    dump: () => Object.fromEntries(store),
  };
}

describe("the port's default-model override", () => {
  test("the port composite ships defaultModel as haiku; the vendored schema stays null", () => {
    const portRow = OWL_CLAUDE_SCHEMA.settings.find((s) => s.id === "defaultModel");
    const vendoredRow = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "defaultModel");
    expect(portRow?.defaultValue).toBe("haiku");
    expect(vendoredRow?.defaultValue).toBeNull();
  });

  test("withPortDefaults overrides exactly the four port-defaulted shared rows — every other row is untouched", () => {
    const base = withPortFields(SESSION_OWL_SCHEMA);
    const overridden = withPortDefaults(base);
    expect(overridden.settings.length).toBe(base.settings.length);
    for (const [i, row] of base.settings.entries()) {
      const after = overridden.settings[i];
      if (row.id === "defaultModel") {
        expect(after.defaultValue).toBe(PORT_DEFAULT_MODEL);
        expect(after.defaultValue).toBe("haiku");
      } else if (row.id === "defaultThinkingLevel") {
        expect(after.defaultValue).toBe(PORT_DEFAULT_THINKING_LEVEL);
        expect(after.defaultValue).toBe("high");
      } else if (row.id === "findTimeoutMs") {
        expect(after.defaultValue).toBe(8_000); // under the host's ~10s hook cut
        // only values the sandbox's 8s cap lets through are offered
        expect((after as { presets?: unknown }).presets).toEqual([
          ["3s", 3_000],
          ["5s", 5_000],
          ["8s", 8_000],
        ]);
      } else if (row.id === "hideThinking") {
        expect(after.defaultValue).toBe(true); // the host reviews model-facing content
      } else {
        expect(after).toBe(row); // same reference — no accidental rebuild
      }
    }
  });

  test("PORT_DEFAULTS_CONFIG mirrors every composite row's default (the derivation rule)", () => {
    expect(Object.keys(PORT_DEFAULTS_CONFIG).length).toBe(OWL_CLAUDE_SCHEMA.settings.length);
    for (const row of OWL_CLAUDE_SCHEMA.settings) {
      expect(PORT_DEFAULTS_CONFIG).toHaveProperty(row.id, row.defaultValue);
    }
    // spot values: the port's own defaults, not the vendored ones
    expect(PORT_DEFAULTS_CONFIG.defaultModel).toBe("haiku");
    expect(PORT_DEFAULTS_CONFIG.defaultThinkingLevel).toBe("high");
    expect((PORT_DEFAULTS_CONFIG as { keepRecentTokens?: unknown }).keepRecentTokens).toBe(20_000);
    expect((PORT_DEFAULTS_CONFIG as { keptTailAggregatedThinking?: unknown }).keptTailAggregatedThinking).toBe(false);
    expect(PORT_DEFAULTS_CONFIG.enabled).toBe(true);
  });
});

describe("the port's thinking-knob defaults", () => {
  test("the port composite ships defaultThinkingLevel high; the vendored schema stays null", () => {
    const thinkingRow = OWL_CLAUDE_SCHEMA.settings.find((s) => s.id === "defaultThinkingLevel");
    const vendoredThinkingRow = SESSION_OWL_SCHEMA.settings.find((s) => s.id === "defaultThinkingLevel");
    expect(thinkingRow?.defaultValue).toBe("high");
    expect(vendoredThinkingRow?.defaultValue).toBeNull();
  });

  test("the port-only Keep-tail-thinking row ships false — the section is not rendered by default", () => {
    const row = OWL_CLAUDE_SCHEMA.settings.find((s) => s.id === "keptTailAggregatedThinking");
    expect(row?.type).toBe("boolean");
    expect(row?.defaultValue).toBe(false);
  });

  test("a fresh load with no files resolves both thinking knobs to the port defaults", async () => {
    const lib = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs: memFs() as never,
      env: memEnv() as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await lib.load("/proj", "/home/.claude");
    expect(lib.getSettings().defaultThinkingLevel).toBe("high");
    expect(lib.getSettings().keptTailAggregatedThinking).toBe(false);
  });

  test("re-enabling the tail-thinking section persists as a value and survives a reload", async () => {
    const fs = memFs();
    const lib = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs: fs as never,
      env: memEnv() as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await lib.load("/proj", "/home/.claude");
    lib.updateSetting("keptTailAggregatedThinking", true, { level: "session" });
    expect(lib.getSettings().keptTailAggregatedThinking).toBe(true);

    // a second handle over the same files: the explicit true rides the
    // env-var ladder back in, not the default
    const envDump = memEnv({ TEST_OWL_SETTINGS: JSON.stringify(lib.getSettings()) });
    const second = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs,
      env: envDump as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await second.load("/proj", "/home/.claude");
    expect(second.getSettings().keptTailAggregatedThinking).toBe(true);
  });
});

describe("the haiku default through the real settings library", () => {
  test("a fresh load with no files resolves defaultModel to haiku", async () => {
    const lib = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs: memFs() as never,
      env: memEnv() as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await lib.load("/proj", "/home/.claude");
    expect(lib.getSettings().defaultModel).toBe("haiku");
  });

  test("picking Session default (null) persists as a value and survives a reload", async () => {
    const fs = memFs();
    const lib = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs: fs as never,
      env: memEnv() as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await lib.load("/proj", "/home/.claude");
    lib.updateSetting("defaultModel", null, { level: "session" });
    expect(lib.getSettings().defaultModel).toBeNull();

    // a second handle over the same (empty) files: the explicit null rides
    // the env-var ladder back in, not the default
    const envDump = memEnv({ TEST_OWL_SETTINGS: JSON.stringify(lib.getSettings()) });
    const second = createSettingsExtension<Record<string, unknown>>(OWL_CLAUDE_SCHEMA as never, {
      fs,
      env: envDump as never,
      envVar: "TEST_OWL_SETTINGS",
    });
    await second.load("/proj", "/home/.claude");
    expect(second.getSettings().defaultModel).toBeNull();
  });

  test("an explicit null default falls the stages back to the session model; haiku routes them", () => {
    const reverted: Parameters<typeof stageModelFromSettings>[0] = {
      observerModel: null,
      builderModel: null,
      selectorModel: null,
      defaultModel: null,
      defaultThinkingLevel: null,
      observerThinkingLevel: null,
      builderThinkingLevel: null,
      selectorThinkingLevel: null,
    };
    expect(stageModelFromSettings(reverted, "observer")).toBeUndefined();
    expect(stageModelFromSettings(reverted, "builder")).toBeUndefined();
    expect(stageModelFromSettings(reverted, "selector")).toBeUndefined();

    const defaults = PORT_DEFAULTS_CONFIG as SessionOwlConfig;
    expect(
      stageModelFromSettings(
        {
          observerModel: defaults.observerModel,
          builderModel: defaults.builderModel,
          selectorModel: defaults.selectorModel,
          defaultModel: defaults.defaultModel,
          defaultThinkingLevel: null,
          observerThinkingLevel: null,
          builderThinkingLevel: null,
          selectorThinkingLevel: null,
        },
        "observer",
      ),
    ).toBe("haiku");
  });
});
