// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// Fork-point segments of an Observer gap. Every conversation of a session
// family cuts its unobserved entries after the fork points lying on its
// branch, so no chunk ever straddles one: the stretch a fork shares with its
// parent then chunks into the same ranges in both conversations (chunking is
// deterministic and both start from the same inherited frontier), and a
// whole observation over it stays valid in either branch.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/**
 * The gap entries to cut after: for every fork point on the branch, the gap's
 * last entry at or before the point's row. An entry's id is its first row's
 * uuid, so a point row that yields no entry of its own still cuts after the
 * entry before it. A point before the gap's first entry cuts nothing, and
 * neither does a cut after the gap's last entry.
 */
export function splitAfterIds(
  gapIds: readonly string[],
  branchRowIds: readonly string[],
  points: ReadonlySet<string>,
): ReadonlySet<string> {
  const cuts = new Set<string>();
  if (points.size === 0 || gapIds.length === 0) return cuts;
  const inGap = new Set(gapIds);
  let lastGapEntry: string | null = null;
  for (const rowId of branchRowIds) {
    if (inGap.has(rowId)) lastGapEntry = rowId;
    if (points.has(rowId) && lastGapEntry !== null) cuts.add(lastGapEntry);
  }
  cuts.delete(gapIds[gapIds.length - 1] as string);
  return cuts;
}

/** The gap in branch order, cut after each entry of `splitAfter`. */
export function segmentsAfter(entries: readonly SessionEntry[], splitAfter: ReadonlySet<string>): SessionEntry[][] {
  const segments: SessionEntry[][] = [];
  let current: SessionEntry[] = [];
  for (const entry of entries) {
    current.push(entry);
    if (splitAfter.has(entry.id)) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}
