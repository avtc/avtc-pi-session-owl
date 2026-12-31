// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The compaction reminder core: the setting parse, the text, and the
// once-per-compaction latch.

import { afterEach, describe, expect, it } from "vitest";
import { clearPendingCompact, setPendingCompact } from "../../src/compaction/agent-compact-core.js";
import {
  type CompactReminderSettings,
  type ContextFill,
  compactNotesReminderText,
  compactReminderText,
  parseCompactReminder,
  rearmCompactReminder,
  rearmCompactRemindersForSession,
  takeCompactReminder,
} from "../../src/compaction/compact-reminder.js";

const KEY = "reminder-key";
const take = (key: string, fill: ContextFill, settings: CompactReminderSettings) =>
  takeCompactReminder(key, fill, settings, compactReminderText);
const at600 = { agentCompact: "on", compactReminder: "600K" };

afterEach(() => {
  rearmCompactReminder(KEY);
  clearPendingCompact(KEY);
});

describe("parseCompactReminder", () => {
  it("reads a size, or a distance from the full window; off and garbage never remind", () => {
    expect(parseCompactReminder("800K")).toEqual({ tokens: 800_000, beforeFull: false });
    expect(parseCompactReminder("-70k")).toEqual({ tokens: 70_000, beforeFull: true });
    for (const value of ["off", "", "0K", "-0K", "--5K", "abc", "800000"]) {
      expect(parseCompactReminder(value)).toBeNull();
    }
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

describe("compactNotesReminderText", () => {
  it("asks for the notes and promises no compaction at the end of the turn", () => {
    expect(compactNotesReminderText(850_000, 1_000_000)).toBe(
      "The context holds 850K of 1M tokens and compacts automatically when it fills up. Please leave your continue notes with owl_compact at a moment that suits your work.",
    );
    expect(compactNotesReminderText(850_000, null)).toContain("holds 850K tokens and compacts automatically");
  });
});

describe("takeCompactReminder", () => {
  it("counts a minus setting back from the model's window, whatever its size", () => {
    const back70 = { agentCompact: "on", compactReminder: "-70K" };
    expect(take(KEY, { tokens: 129_999, window: 200_000 }, back70)).toBeNull();
    expect(take(KEY, { tokens: 130_000, window: 200_000 }, back70)).toContain("130K of 200K");
    expect(take("other-key", { tokens: 929_999, window: 1_000_000 }, back70)).toBeNull();
    expect(take("other-key", { tokens: 930_000, window: 1_000_000 }, back70)).toContain("930K of 1M");
    rearmCompactReminder("other-key");
  });

  it("names no point on an unknown window, or on one no larger than the distance", () => {
    const back200 = { agentCompact: "on", compactReminder: "-200K" };
    expect(take(KEY, { tokens: 900_000, window: null }, back200)).toBeNull();
    expect(take(KEY, { tokens: 190_000, window: 200_000 }, back200)).toBeNull();
  });

  it("an ended session arms its main and loop conversations, no other's", () => {
    const fill = { tokens: 650_000, window: null };
    for (const key of ["s1", "s1|ag-1", "s10"]) expect(take(key, fill, at600)).not.toBeNull();
    rearmCompactRemindersForSession("s1");
    expect(take("s1", fill, at600)).not.toBeNull();
    expect(take("s1|ag-1", fill, at600)).not.toBeNull();
    expect(take("s10", fill, at600)).toBeNull();
    for (const key of ["s1", "s1|ag-1", "s10"]) rearmCompactReminder(key);
  });

  it("is due once from the setting up, and again only after the fill dropped below it", () => {
    expect(take(KEY, { tokens: 599_999, window: 1_000_000 }, at600)).toBeNull();
    expect(take(KEY, { tokens: 600_000, window: 1_000_000 }, at600)).toContain("600K of 1M");
    expect(take(KEY, { tokens: 700_000, window: 1_000_000 }, at600)).toBeNull();
    expect(take(KEY, { tokens: null, window: null }, at600)).toBeNull(); // unknown arms nothing
    expect(take(KEY, { tokens: 710_000, window: 1_000_000 }, at600)).toBeNull();
    expect(take(KEY, { tokens: 40_000, window: 1_000_000 }, at600)).toBeNull();
    expect(take(KEY, { tokens: 650_000, window: 1_000_000 }, at600)).toContain("650K of 1M");
  });

  it("conversations are counted apart", () => {
    const fill = { tokens: 650_000, window: null };
    expect(take(KEY, fill, at600)).not.toBeNull();
    expect(take("other-key", fill, at600)).not.toBeNull();
    rearmCompactReminder("other-key");
  });

  it("asks nothing the agent cannot do: agentCompact off, or its own floor not reached", () => {
    const fill = { tokens: 300_000, window: 1_000_000 };
    expect(take(KEY, fill, { agentCompact: "off", compactReminder: "200K" })).toBeNull();
    expect(take(KEY, fill, { agentCompact: "on>500K", compactReminder: "200K" })).toBeNull();
    expect(take(KEY, { ...fill, tokens: 500_000 }, { agentCompact: "on>500K", compactReminder: "200K" })).toContain(
      "500K",
    );
  });

  it("stays silent while a compaction is scheduled, without spending the reminder", () => {
    const fill = { tokens: 650_000, window: 1_000_000 };
    setPendingCompact(KEY, "the plan");
    expect(take(KEY, fill, at600)).toBeNull();
    clearPendingCompact(KEY);
    expect(take(KEY, fill, at600)).not.toBeNull();
  });
});
