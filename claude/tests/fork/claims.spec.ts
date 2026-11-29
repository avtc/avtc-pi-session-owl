// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The session family's claims over shared stretches: who holds which entries,
// when a waiter wakes, and what counts as another member's release.
import { describe, expect, test } from "vitest";
import { familyClaimsFor, settledOrAborted } from "../../host/fork/claims.js";

describe("fork claims", () => {
  test("another member's claim over any of the ids is held elsewhere; the conversation's own never is", () => {
    const main = familyClaimsFor("claims-u1", "main");
    const fork = familyClaimsFor("claims-u1", "fork");
    const release = main.claim(["t1", "t2"]);
    expect(fork.heldElsewhere(["t0", "t2"])?.key).toBe("main");
    expect(fork.heldElsewhere(["t3"])).toBeNull();
    expect(main.heldElsewhere(["t1"])).toBeNull();
    release();
    expect(fork.heldElsewhere(["t1", "t2"])).toBeNull();
  });

  test("claims are per session: another session's member never holds this session's entries", () => {
    const release = familyClaimsFor("claims-u2a", "main").claim(["t1"]);
    expect(familyClaimsFor("claims-u2b", "fork").heldElsewhere(["t1"])).toBeNull();
    release();
  });

  test("the release wakes every waiter once; a second release is a no-op", async () => {
    const main = familyClaimsFor("claims-u3", "main");
    const fork = familyClaimsFor("claims-u3", "fork");
    const grandchild = familyClaimsFor("claims-u3", "grandchild");
    const release = main.claim(["t1"]);
    const woken: string[] = [];
    const waits = [fork, grandchild].map((member, index) =>
      member.heldElsewhere(["t1"])?.settled.then(() => woken.push(String(index))),
    );
    await Promise.resolve();
    expect(woken).toEqual([]);
    release();
    release();
    await Promise.all(waits);
    expect(woken.sort()).toEqual(["0", "1"]);
    expect(fork.othersReleased()).toBe(1);
  });

  test("only the other members' releases count", () => {
    const main = familyClaimsFor("claims-u4", "main");
    const fork = familyClaimsFor("claims-u4", "fork");
    main.claim(["t1"])();
    fork.claim(["t2"])();
    fork.claim(["t3"])();
    expect(main.othersReleased()).toBe(2);
    expect(fork.othersReleased()).toBe(1);
  });

  test("a wait ends at the claim's release or the waiter's abort, whichever comes first", async () => {
    const main = familyClaimsFor("claims-u5", "main");
    const fork = familyClaimsFor("claims-u5", "fork");
    const release = main.claim(["t1"]);
    const holder = fork.heldElsewhere(["t1"]);
    expect(holder).not.toBeNull();
    if (holder === null) return;
    const abort = new AbortController();
    const waited = settledOrAborted(holder, abort.signal);
    abort.abort();
    await waited; // returns although main still holds its claim
    expect(fork.heldElsewhere(["t1"])?.key).toBe("main");
    release();
    await settledOrAborted(holder, new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort();
    await settledOrAborted({ key: "main", settled: new Promise<void>(() => {}), withdraw: () => {} }, aborted.signal);
  });

  test("a claim is awaited only while a member actually waits on it — an aborted wait counts no more", async () => {
    const main = familyClaimsFor("claims-u6", "main");
    const fork = familyClaimsFor("claims-u6", "fork");
    const release = main.claim(["t1"]);
    expect(main.awaited()).toBe(false);
    const holder = fork.heldElsewhere(["t1"]);
    if (holder === null) throw new Error("held by main");
    const abort = new AbortController();
    const waited = settledOrAborted(holder, abort.signal);
    expect(main.awaited()).toBe(true); // the fork waits
    abort.abort();
    await waited;
    expect(main.awaited()).toBe(false); // it waits no more
    // a wait begun after the waiter's abort never counts
    const late = fork.heldElsewhere(["t1"]);
    if (late === null) throw new Error("held by main");
    await settledOrAborted(late, abort.signal);
    expect(main.awaited()).toBe(false);
    release();
  });
});
