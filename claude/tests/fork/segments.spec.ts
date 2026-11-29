// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Fork-point segments: the cuts an Observer gap makes after the fork points
// on its branch, and the segments those cuts produce.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { endsAtFork, segmentsAfter, splitAfterIds } from "../../host/fork/segments.js";

const entry = (id: string): SessionEntry => ({ id }) as unknown as SessionEntry;

describe("fork segments — the cuts", () => {
  test("a fork point at a gap entry cuts after that entry", () => {
    const cuts = splitAfterIds(["e1", "e2", "e3"], ["e1", "e2", "e3"], new Set(["e2"]));
    expect([...cuts]).toEqual(["e2"]);
  });

  test("a fork point row with no entry of its own cuts after the gap entry before it", () => {
    // the point row yields no entry of its own; the row before it belongs to the first entry's group
    const cuts = splitAfterIds(["e1", "e3"], ["e1", "e1-member", "point-row", "e3"], new Set(["point-row"]));
    expect([...cuts]).toEqual(["e1"]);
  });

  test("a fork point before the gap's first entry cuts nothing", () => {
    const cuts = splitAfterIds(["e3", "e4"], ["e1", "e2", "e3", "e4"], new Set(["e1"]));
    expect(cuts.size).toBe(0);
  });

  test("a fork point at or past the gap's last entry follows the last entry: the whole gap is shared", () => {
    const branch = ["e1", "e2", "r3"];
    const gap = ["e1", "e2"].map(entry);
    for (const point of ["e2", "r3"]) {
      const cuts = splitAfterIds(["e1", "e2"], branch, new Set([point]));
      expect([...cuts]).toEqual(["e2"]);
      const segments = segmentsAfter(gap, cuts);
      expect(segments.map((s) => s.map((e) => e.id))).toEqual([["e1", "e2"]]);
      expect(endsAtFork(segments[0] ?? [], cuts)).toBe(true);
    }
  });

  test("a fork point that is not on the branch cuts nothing", () => {
    const cuts = splitAfterIds(["e1", "e2"], ["e1", "e2"], new Set(["elsewhere"]));
    expect(cuts.size).toBe(0);
  });

  test("several fork points cut after each; no points, no cuts", () => {
    const ids = ["e1", "e2", "e3", "e4"];
    expect([...splitAfterIds(ids, ids, new Set(["e1", "e3"]))].sort()).toEqual(["e1", "e3"]);
    expect(splitAfterIds(ids, ids, new Set()).size).toBe(0);
  });
});

describe("fork segments — the segments", () => {
  test("the gap splits after each cut entry, in branch order", () => {
    const gap = ["e1", "e2", "e3", "e4"].map(entry);
    const segments = segmentsAfter(gap, new Set(["e1", "e3"]));
    expect(segments.map((s) => s.map((e) => e.id))).toEqual([["e1"], ["e2", "e3"], ["e4"]]);
  });

  test("a segment ending where a fork point follows is shared; the stretch after the last one is the conversation's own", () => {
    const gap = ["e1", "e2", "e3"].map(entry);
    const cuts = new Set(["e1"]);
    const [shared, own] = segmentsAfter(gap, cuts);
    expect(endsAtFork(shared ?? [], cuts)).toBe(true);
    expect(endsAtFork(own ?? [], cuts)).toBe(false);
    expect(endsAtFork([], cuts)).toBe(false);
  });

  test("without cuts the gap is one segment; an empty gap has none", () => {
    const gap = ["e1", "e2"].map(entry);
    expect(segmentsAfter(gap, new Set()).map((s) => s.length)).toEqual([2]);
    expect(segmentsAfter([], new Set(["e1"]))).toEqual([]);
  });
});
