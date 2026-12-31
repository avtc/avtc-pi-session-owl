// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Who opened a turn, read off the row appended right before it: queued
// deliveries are recognized, everything else counts as the person's.

import { afterEach, describe, expect, it } from "vitest";
import { clearTurnOpener, isDeliveryTurn, noteTurnOpener } from "../../host/compaction/turn-opener.js";

function row(door: string, kind: string, text: string, type = "user") {
  return { door, origin: { kind }, message: { type, content: [{ type: "text", text }] } };
}

afterEach(clearTurnOpener);

describe("isDeliveryTurn", () => {
  it.each([
    ["prompt", "task-notification"],
    ["prompt", "peer"],
    ["prompt", "peer-send-message"],
    ["prompt", "coordinator"],
    ["note", "engine"],
  ])("a %s row of origin %s opens a delivery's turn", (door, kind) => {
    noteTurnOpener(row(door, kind, "ping"));
    expect(isDeliveryTurn("ping")).toBe(true);
  });

  it.each([
    ["prompt", "composer"],
    ["prompt", "bridge"],
    ["prompt", "sdk"],
    ["prompt", "plugin"],
    ["prompt", "scheduled-trigger"],
    ["prompt", "unclassified"],
    ["note", "plugin"],
  ])("a %s row of origin %s does not", (door, kind) => {
    noteTurnOpener(row(door, kind, "ping"));
    expect(isDeliveryTurn("ping")).toBe(false);
  });

  it("the row must be the turn's own text, and later non-opening rows do not hide it", () => {
    noteTurnOpener(row("prompt", "task-notification", "ping"));
    noteTurnOpener(row("attachment", "engine", "environment", "attachment"));
    noteTurnOpener(row("queue", "engine", "typed later"));
    expect(isDeliveryTurn("ping")).toBe(true);
    expect(isDeliveryTurn("something else")).toBe(false);
    expect(isDeliveryTurn("")).toBe(false);
  });

  it("nothing noted reads as the person's", () => {
    expect(isDeliveryTurn("ping")).toBe(false);
  });
});
