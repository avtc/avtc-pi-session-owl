// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The per-conversation compaction claims: every compaction owl's hook saw
// marks its rows owl-known for Channel C — opened at the compact event,
// re-opened at the hook's exit for every outcome, so a native compaction
// the hook passed through stays covered while the engine summarizes.
import { describe, expect, test } from "vitest";
import { COMPACT_CLAIM_MS, createCompactClaims } from "../../host/conflicts/compact-claims.js";

const MINUTE = 60_000;

describe("compaction claims", () => {
  test("an opened claim covers the conversation's rows from the compact event on", () => {
    const claims = createCompactClaims();
    claims.open("main", 1_000);
    expect(claims.match("main", 1_000, 1_010)).toBe("skip");
    expect(claims.match("main", 999, 1_010)).toBeNull(); // a row older than the event is not this compaction's
    expect(claims.match("other", 1_000, 1_010)).toBeNull(); // per conversation
  });

  test("a pass re-opens the claim at the hook's exit: native rows landing minutes later stay owl-known", () => {
    const claims = createCompactClaims();
    claims.open("main", 0);
    claims.settle("main", "skip", 10_000); // the hook returned (pass) after 10s
    // the engine's own summarization of a large session lands its rows ~2 min later
    expect(claims.match("main", 10_000 + 2 * MINUTE, 10_000 + 2 * MINUTE)).toBe("skip");
  });

  test("an answer re-opens the claim at the verdict with the answer kind", () => {
    const claims = createCompactClaims();
    claims.open("main", 0);
    claims.settle("main", "answer", 80 * MINUTE); // a long ensure-ready gate
    expect(claims.match("main", 80 * MINUTE + 5, 80 * MINUTE + 5)).toBe("answer");
  });

  test("the claim expires one window after the hook's exit", () => {
    const claims = createCompactClaims();
    claims.open("main", 0);
    claims.settle("main", "skip", 1_000);
    expect(claims.match("main", 1_000 + COMPACT_CLAIM_MS, 1_000 + COMPACT_CLAIM_MS)).toBe("skip");
    expect(claims.match("main", 1_001 + COMPACT_CLAIM_MS, 1_001 + COMPACT_CLAIM_MS)).toBeNull();
  });

  test("the window covers a large session's native summarization", () => {
    expect(COMPACT_CLAIM_MS).toBeGreaterThanOrEqual(10 * MINUTE);
  });

  test("a claim stays non-one-shot: both rows of one compaction match", () => {
    const claims = createCompactClaims();
    claims.open("main", 0);
    claims.settle("main", "skip", 10);
    expect(claims.match("main", 20, 20)).toBe("skip");
    expect(claims.match("main", 21, 21)).toBe("skip");
  });

  test("a settle without an open (no event seen) still claims; clear drops everything", () => {
    const claims = createCompactClaims();
    claims.settle("main", "skip", 0);
    expect(claims.match("main", 1, 1)).toBe("skip");
    claims.clear();
    expect(claims.match("main", 1, 1)).toBeNull();
  });

  test("opening prunes expired claims of other conversations", () => {
    const claims = createCompactClaims();
    claims.open("old", 0);
    claims.open("new", COMPACT_CLAIM_MS + 1);
    expect(claims.size()).toBe(1);
  });
});
