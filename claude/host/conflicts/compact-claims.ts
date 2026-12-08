// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The per-conversation compaction claims Channel C reads: a compaction owl's
// session.compact hook saw — answered, declined, or passed through to the
// engine — is owl-known, and so are the door-compaction rows it produces.
// The claim opens at the compact event and re-opens at the hook's exit for
// EVERY outcome: owl's answer rows land right after its verdict (which can
// come long after the event — the ensure-ready gate waits for its stages),
// and a pass hands the event to the engine, whose own summarization of a
// large session lands its rows minutes after the hook returned. Non-one-shot:
// the platform persists one compaction as up to two rows, and each matches.

/** How long a claim stays open after the hook's exit — sized for the
 *  engine's own summarization of a large session (measured: ~2 min for a
 *  735k-token conversation). A compaction that never produced rows (the
 *  user cancelled it) leaves the claim open for this long; a foreign row
 *  that bypassed owl's hook inside that window is the accepted miss. */
export const COMPACT_CLAIM_MS = 10 * 60_000;

/** Which outcome the claim records for a matched row: "answer" — owl's own
 *  verdict replaced the native compaction; "skip" — owl was consulted and
 *  the compaction is the engine's (declined or passed through). */
type CompactClaimKind = "skip" | "answer";

interface Claim {
  /** Rows timestamped before this are not this compaction's. */
  from: number;
  /** The claim's expiry. */
  until: number;
  kind: CompactClaimKind;
}

export interface CompactClaims {
  /** The compact event arrived for the conversation: open a claim from now. */
  open: (key: string, now: number) => void;
  /** The hook is returning: re-open the claim from now with the outcome's kind. */
  settle: (key: string, kind: CompactClaimKind, now: number) => void;
  /** The claim kind covering a compaction row of the conversation, or null
   *  (no claim, the row predates it, or it expired). */
  match: (key: string, rowAt: number, now: number) => CompactClaimKind | null;
  /** Drop every claim (session end). */
  clear: () => void;
  /** The live claim count (bounded by the process's conversation count). */
  size: () => number;
}

export function createCompactClaims(windowMs: number = COMPACT_CLAIM_MS): CompactClaims {
  const claims = new Map<string, Claim>();
  const prune = (now: number): void => {
    for (const [key, claim] of claims) {
      if (now > claim.until) claims.delete(key);
    }
  };
  return {
    open: (key, now) => {
      prune(now);
      claims.set(key, { from: now, until: now + windowMs, kind: "skip" });
    },
    settle: (key, kind, now) => {
      claims.set(key, { from: now, until: now + windowMs, kind });
    },
    match: (key, rowAt, now) => {
      const claim = claims.get(key);
      if (claim === undefined || rowAt < claim.from || now > claim.until) return null;
      return claim.kind;
    },
    clear: () => claims.clear(),
    size: () => claims.size,
  };
}
