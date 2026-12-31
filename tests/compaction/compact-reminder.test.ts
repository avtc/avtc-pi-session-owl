// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The compaction reminder core: the setting parse, the text, and the
// once-per-compaction latch.

import { afterEach, describe, expect, it } from "vitest";
import { clearPendingCompact, setPendingCompact } from "../../src/compaction/agent-compact-core.js";
import {
  compactReminderText,
  parseCompactReminder,
  rearmCompactReminder,
  takeCompactReminder,
} from "../../src/compaction/compact-reminder.js";

const KEY = "reminder-key";
const at600 = { agentCompact: "on", compactReminder: "600K" };

afterEach(() => {
  rearmCompactReminder(KEY);
  clearPendingCompact(KEY);
});

describe("parseCompactReminder", () => {
  it("reads thousands of tokens; off and garbage never remind", () => {
    expect(parseCompactReminder("800K")).toBe(800_000);
    expect(parseCompactReminder("100k")).toBe(100_000);
    for (const value of ["off", "", "0K", "abc", "800000"]) expect(parseCompactReminder(value)).toBeNull();
  });
});

describe("compactReminderText", () => {
  it("states the fill, the window when it is known, and the ask", () => {
    expect(compactReminderText(812_345, 1_000_000)).toBe(
      "The context holds 812K of 1M tokens. Please schedule a compaction with owl_compact at a moment that suits your work.",
    );
    expect(compactReminderText(812_345, null)).toBe(
      "The context holds 812K tokens. Please schedule a compaction with owl_compact at a moment that suits your work.",
    );
    expect(compactReminderText(1_048_576, 2_000_000)).toContain("1.05M of 2M tokens");
    expect(compactReminderText(150_000, 200_000)).toContain("150K of 200K tokens");
  });
});

describe("takeCompactReminder", () => {
  it("is due once from the setting up, and again only after the fill dropped below it", () => {
    expect(takeCompactReminder(KEY, { tokens: 599_999, window: 1_000_000 }, at600)).toBeNull();
    expect(takeCompactReminder(KEY, { tokens: 600_000, window: 1_000_000 }, at600)).toContain("600K of 1M");
    expect(takeCompactReminder(KEY, { tokens: 700_000, window: 1_000_000 }, at600)).toBeNull();
    expect(takeCompactReminder(KEY, { tokens: null, window: null }, at600)).toBeNull(); // unknown arms nothing
    expect(takeCompactReminder(KEY, { tokens: 710_000, window: 1_000_000 }, at600)).toBeNull();
    expect(takeCompactReminder(KEY, { tokens: 40_000, window: 1_000_000 }, at600)).toBeNull();
    expect(takeCompactReminder(KEY, { tokens: 650_000, window: 1_000_000 }, at600)).toContain("650K of 1M");
  });

  it("conversations are counted apart", () => {
    const fill = { tokens: 650_000, window: null };
    expect(takeCompactReminder(KEY, fill, at600)).not.toBeNull();
    expect(takeCompactReminder("other-key", fill, at600)).not.toBeNull();
    rearmCompactReminder("other-key");
  });

  it("asks nothing the agent cannot do: agentCompact off, or its own floor not reached", () => {
    const fill = { tokens: 300_000, window: 1_000_000 };
    expect(takeCompactReminder(KEY, fill, { agentCompact: "off", compactReminder: "200K" })).toBeNull();
    expect(takeCompactReminder(KEY, fill, { agentCompact: "on>500K", compactReminder: "200K" })).toBeNull();
    expect(
      takeCompactReminder(KEY, { ...fill, tokens: 500_000 }, { agentCompact: "on>500K", compactReminder: "200K" }),
    ).toContain("500K");
  });

  it("stays silent while a compaction is scheduled, without spending the reminder", () => {
    const fill = { tokens: 650_000, window: 1_000_000 };
    setPendingCompact(KEY, "the plan");
    expect(takeCompactReminder(KEY, fill, at600)).toBeNull();
    clearPendingCompact(KEY);
    expect(takeCompactReminder(KEY, fill, at600)).not.toBeNull();
  });
});
