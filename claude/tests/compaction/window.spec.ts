// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The compaction window: what the person configured, per model or for all,
// against the model's own window.

import { describe, expect, it } from "vitest";
import { compactionWindow, configuredCompactionWindow } from "../../host/compaction/window.js";

const settings = {
  modelSettings: {
    "muse-ember-1.1": { autoCompactWindow: 1_000_000 },
    "claude-sonnet-5-5": { effortLevel: "medium", autoCompactWindow: 500_000 },
    "qwen3.8-27b": { effortLevel: "xhigh" },
  },
};

describe("configuredCompactionWindow", () => {
  it("reads the model's own entry", () => {
    expect(configuredCompactionWindow("muse-ember-1.1", settings, undefined)).toBe(1_000_000);
    expect(configuredCompactionWindow("claude-sonnet-5-5", settings, undefined)).toBe(500_000);
  });

  it("spellings of one model match: case, context suffix, release date", () => {
    expect(configuredCompactionWindow("Muse-Ember-1.1", settings, undefined)).toBe(1_000_000);
    expect(configuredCompactionWindow("claude-sonnet-5-5[1m]", settings, undefined)).toBe(500_000);
    expect(configuredCompactionWindow("claude-sonnet-5-5-20260901", settings, undefined)).toBe(500_000);
  });

  it("an entry without a window, or no entry, falls to the setting for every model", () => {
    expect(configuredCompactionWindow("Qwen3.8-27B", settings, undefined)).toBeNull();
    expect(configuredCompactionWindow("other", settings, undefined)).toBeNull();
    const all = { ...settings, autoCompactWindow: 300_000 };
    expect(configuredCompactionWindow("Qwen3.8-27B", all, undefined)).toBe(300_000);
    expect(configuredCompactionWindow("muse-ember-1.1", all, undefined)).toBe(1_000_000);
  });

  it("the environment variable wins; an unusable one does not", () => {
    expect(configuredCompactionWindow("muse-ember-1.1", settings, "400000")).toBe(400_000);
    for (const value of ["", "abc", "0", "-5", null]) {
      expect(configuredCompactionWindow("muse-ember-1.1", settings, value)).toBe(1_000_000);
    }
  });

  it("missing or malformed settings read as nothing configured", () => {
    expect(configuredCompactionWindow("m", undefined, undefined)).toBeNull();
    expect(configuredCompactionWindow("m", { modelSettings: null }, undefined)).toBeNull();
    expect(configuredCompactionWindow("m", { modelSettings: { m: null } }, undefined)).toBeNull();
    expect(configuredCompactionWindow("m", { modelSettings: { m: { autoCompactWindow: "x" } } }, undefined)).toBeNull();
  });
});

describe("compactionWindow", () => {
  it("is the lower of the two, or the one that is known", () => {
    expect(compactionWindow(1_000_000, 500_000)).toBe(500_000);
    expect(compactionWindow(200_000, 1_000_000)).toBe(200_000);
    expect(compactionWindow(null, 1_000_000)).toBe(1_000_000);
    expect(compactionWindow(1_000_000, null)).toBe(1_000_000);
    expect(compactionWindow(null, null)).toBeNull();
  });
});
