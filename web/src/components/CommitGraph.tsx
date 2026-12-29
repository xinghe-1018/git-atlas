import type { GraphRow } from '../lib/graph';
import { laneColor } from '../lib/graph';

export const GRAPH_LANE_W = 18;
export const GRAPH_PAD = 14;
export const GRAPH_ROW_H = 48;

function xOf(lane: number): number {
  return GRAPH_PAD + lane * GRAPH_LANE_W + GRAPH_LANE_W / 2;
}

export function GraphCell({ row, laneCount, isHead, selected }: {
  row: GraphRow;
  laneCount: number;
  isHead: boolean;
  selected: boolean;
}) {
  const width = GRAPH_PAD * 2 + laneCount * GRAPH_LANE_W;
  const midY = GRAPH_ROW_H / 2;
  const nx = xOf(row.lane);
  const nodeColor = laneColor(row.lane);

  const paths: { d: string; color: string; key: string }[] = [];
  row.passThrough.forEach((j) => {
    const x = xOf(j);
    paths.push({ d: 'M ' + x + ' 0 L ' + x + ' ' + GRAPH_ROW_H, color: laneColor(j), key: 'p' + j });
  });
  row.topLinks.forEach((l, i) => {
    const x1 = xOf(l.from);
    const x2 = xOf(l.to);
    const d = x1 === x2
      ? 'M ' + x1 + ' 0 L ' + x1 + ' ' + midY
      : 'M ' + x1 + ' 0 C ' + x1 + ' ' + midY + ', ' + x2 + ' 0, ' + x2 + ' ' + midY;
    paths.push({ d, color: laneColor(l.from), key: 't' + i });
  });
  row.bottomLinks.forEach((l, i) => {
    const x1 = xOf(l.from);
    const x2 = xOf(l.to);
    const d = x1 === x2
      ? 'M ' + x1 + ' ' + midY + ' L ' + x1 + ' ' + GRAPH_ROW_H
      : 'M ' + x1 + ' ' + midY + ' C ' + x1 + ' ' + GRAPH_ROW_H + ', ' + x2 + ' ' + midY + ', ' + x2 + ' ' + GRAPH_ROW_H;
    paths.push({ d, color: laneColor(l.from), key: 'b' + i });
  });

  return (
    <svg className="hist-graph" width={width} height={GRAPH_ROW_H} viewBox={'0 0 ' + width + ' ' + GRAPH_ROW_H} aria-hidden="true">
      {paths.map((p) => (
        <path key={p.key} d={p.d} fill="none" stroke={p.color} strokeWidth={2} strokeLinecap="round" opacity={0.9} />
      ))}
      <circle className={'graph-ring graph-ring--head' + (isHead ? ' is-on' : '')} cx={nx} cy={midY} r={8.5} fill="none" stroke={nodeColor} strokeWidth={1.5} />
      <circle className={'graph-ring graph-ring--sel' + (selected ? ' is-on' : '')} cx={nx} cy={midY} r={9} fill="none" stroke={nodeColor} strokeWidth={1.5} />
      {row.isMerge ? (
        <>
          <circle cx={nx} cy={midY} r={5} fill="var(--surface)" stroke={nodeColor} strokeWidth={2.4} />
          <circle cx={nx} cy={midY} r={1.8} fill={nodeColor} />
        </>
      ) : (
        <circle cx={nx} cy={midY} r={4.4} fill={nodeColor} stroke="var(--surface)" strokeWidth={2} />
      )}
    </svg>
  );
}
