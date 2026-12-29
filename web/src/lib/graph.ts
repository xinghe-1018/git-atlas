import type { CommitSummary } from '@shared/types';

export interface GraphLink {
  from: number;
  to: number;
}

export interface GraphRow {
  sha: string;
  lane: number;
  /** Links entering the node from the top of the row (lane index at top -> node lane). */
  topLinks: GraphLink[];
  /** Lanes that pass straight through this row untouched. */
  passThrough: number[];
  /** Links leaving the node straight to the bottom of the row (node lane -> lane index below). */
  bottomLinks: GraphLink[];
  /** Number of lanes occupied anywhere in this row. */
  laneCount: number;
  isMerge: boolean;
}

export interface GraphLayout {
  rows: GraphRow[];
  laneCount: number;
}

/**
 * Non-shifting lane layout: lanes are fixed slots; freed slots become null and are
 * reused later, so long-running branch lines never wiggle sideways.
 * Commits must be given newest-first (git log --date-order).
 */
export function layoutGraph(commits: CommitSummary[]): GraphLayout {
  const slots: (string | null)[] = [];
  const rows: GraphRow[] = [];
  let laneCount = 1;

  for (const c of commits) {
    const prev = slots.slice();
    let lane = prev.indexOf(c.sha);
    if (lane === -1) {
      const free = prev.indexOf(null);
      if (free !== -1) {
        lane = free;
      } else {
        lane = prev.length;
        slots.push(null);
      }
    }
    // Other lanes that expected this same commit converge into the node and end here.
    for (let j = 0; j < slots.length; j++) {
      if (j !== lane && slots[j] === c.sha) slots[j] = null;
    }

    const extraParents: { sha: string; slot: number }[] = [];
    if (c.parents.length === 0) {
      slots[lane] = null;
    } else {
      slots[lane] = c.parents[0];
      for (let i = 1; i < c.parents.length; i++) {
        const p = c.parents[i];
        let ps = slots.indexOf(p);
        if (ps === -1) {
          ps = -1;
          for (let k = lane + 1; k < slots.length; k++) {
            if (slots[k] === null) { ps = k; break; }
          }
          if (ps === -1) {
            for (let k = lane - 1; k >= 0; k--) {
              if (slots[k] === null) { ps = k; break; }
            }
          }
          if (ps === -1) {
            ps = slots.length;
            slots.push(null);
          }
          slots[ps] = p;
        }
        extraParents.push({ sha: p, slot: ps });
      }
    }
    const next = slots.slice();

    const topLinks: GraphLink[] = [];
    for (let j = 0; j < prev.length; j++) {
      if (prev[j] === c.sha && j !== lane) topLinks.push({ from: j, to: lane });
    }
    // The node's own lane also receives a link from the top when it was already in a lane.
    if (prev[lane] === c.sha) topLinks.unshift({ from: lane, to: lane });

    const passThrough: number[] = [];
    for (let j = 0; j < prev.length; j++) {
      if (j === lane) continue;
      if (prev[j] !== null && next[j] !== null && prev[j] === next[j]) passThrough.push(j);
    }

    const bottomLinks: GraphLink[] = [];
    for (let i = 0; i < c.parents.length; i++) {
      // First parent continues in our own lane; merge parents may share an existing lane.
      if (i === 0) bottomLinks.push({ from: lane, to: lane });
      else {
        const e = extraParents[i - 1];
        bottomLinks.push({ from: lane, to: e.slot });
      }
    }

    let rowLanes = Math.max(prev.length, next.length, lane + 1);
    for (const l of topLinks) rowLanes = Math.max(rowLanes, l.from + 1, l.to + 1);
    for (const l of bottomLinks) rowLanes = Math.max(rowLanes, l.from + 1, l.to + 1);
    for (const j of passThrough) rowLanes = Math.max(rowLanes, j + 1);
    laneCount = Math.max(laneCount, rowLanes);

    rows.push({
      sha: c.sha,
      lane,
      topLinks,
      passThrough,
      bottomLinks,
      laneCount: rowLanes,
      isMerge: c.parents.length > 1,
    });
  }

  return { rows, laneCount };
}

export const LANE_COLORS = 8;
export function laneColor(lane: number): string {
  return 'var(--lane-' + ((lane % LANE_COLORS) + 1) + ')';
}
