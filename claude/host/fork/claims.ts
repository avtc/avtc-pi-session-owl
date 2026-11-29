// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Claims over the stretches a session family shares. An Observer run claims
// the entries of a shared stretch while it observes them; another member's
// run reaching the same entries waits for that claim to settle and then
// imports what the claimant persisted instead of observing it again. A run
// never waits while holding a claim, so waits never form a cycle. Claims live
// in this process only: a second process on the same session observes on its
// own.

/** One run's claim over the entries of a shared stretch. */
interface Claim {
  readonly key: string;
  readonly ids: ReadonlySet<string>;
  /** Resolved when the claim is released. */
  readonly waiters: Array<() => void>;
}

/** A session's in-flight claims and how many each conversation released. */
interface SessionClaims {
  readonly live: Set<Claim>;
  released: number;
  readonly releasedBy: Map<string, number>;
}

/** Another member's in-flight claim over entries a run is about to observe. */
export interface ClaimHolder {
  /** The claimant's conversation key. */
  readonly key: string;
  /** Resolves when the claimant releases (its stretch done, failed or
   *  aborted). */
  readonly settled: Promise<void>;
  /** Stop waiting: the claim is no longer awaited by this waiter (its
   *  `settled` resolves at once). */
  withdraw(): void;
}

/** One conversation's view of its session family's claims. */
export interface FamilyClaims {
  /** Another member's in-flight claim over any of `ids` (null: none). */
  heldElsewhere(ids: Iterable<string>): ClaimHolder | null;
  /** Claim `ids` for this conversation; the returned release frees them (a
   *  second call is a no-op). */
  claim(ids: Iterable<string>): () => void;
  /** How many claims the other members have released so far — a change means
   *  they may have persisted observations since it was last read. */
  othersReleased(): number;
  /** Whether another member waits on a claim this conversation holds. */
  awaited(): boolean;
}

const NONE_RELEASED = 0;
const NONE_WAITING = 0;
const NOT_FOUND = -1;
const sessions = new Map<string, SessionClaims>();

function claimsOf(sessionId: string): SessionClaims {
  let state = sessions.get(sessionId);
  if (state === undefined) {
    state = { live: new Set(), released: NONE_RELEASED, releasedBy: new Map() };
    sessions.set(sessionId, state);
  }
  return state;
}

/** The claims of `key`'s session family (the session's main conversation and
 *  its forks share one set). */
export function familyClaimsFor(sessionId: string, key: string): FamilyClaims {
  const state = claimsOf(sessionId);
  return {
    heldElsewhere(ids) {
      const wanted = [...ids];
      for (const claim of state.live) {
        if (claim.key === key || !wanted.some((id) => claim.ids.has(id))) continue;
        let waiter: (() => void) | null = null;
        const settled = new Promise<void>((resolve) => {
          waiter = resolve;
          claim.waiters.push(resolve);
        });
        return {
          key: claim.key,
          settled,
          withdraw: () => {
            if (waiter === null) return;
            const at = claim.waiters.indexOf(waiter);
            if (at !== NOT_FOUND) claim.waiters.splice(at, 1);
            waiter();
          },
        };
      }
      return null;
    },
    claim(ids) {
      const claim: Claim = { key, ids: new Set(ids), waiters: [] };
      state.live.add(claim);
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        state.live.delete(claim);
        state.released += 1;
        state.releasedBy.set(key, (state.releasedBy.get(key) ?? NONE_RELEASED) + 1);
        for (const wake of claim.waiters.splice(0)) wake();
      };
    },
    othersReleased: () => state.released - (state.releasedBy.get(key) ?? NONE_RELEASED),
    awaited: () => [...state.live].some((claim) => claim.key === key && claim.waiters.length > NONE_WAITING),
  };
}

/** Forget every session's claims (session end). A run still holding a claim
 *  releases it into its own session's set — its waiters still wake. */
export function releaseAllClaims(): void {
  sessions.clear();
}

/** Resolve when `holder` settles or `signal` aborts, whichever comes first. */
export function settledOrAborted(holder: ClaimHolder, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    holder.withdraw(); // never waited: the claim is not awaited by it
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      holder.withdraw();
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void holder.settled.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}
