import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph } from '../web/src/lib/graph.ts';

function mk(sha: string, ...parents: string[]): any {
  return { sha, shortSha: sha.slice(0, 7), parents, author: { name: 'a', email: 'a@b' }, date: '2026-01-01T00:00:00Z', subject: sha, refs: [] };
}

test('linear history stays on lane 0', () => {
  const { rows, laneCount } = layoutGraph([mk('c', 'b'), mk('b', 'a'), mk('a')]);
  assert.equal(laneCount, 1);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0]);
  assert.equal(rows[0].bottomLinks.length, 1);
  assert.equal(rows[2].bottomLinks.length, 0);
});

test('merge commit allocates a second lane for the side branch', () => {
  // m merges a and b; a's parent is base, b's parent is base; base is ancestor.
  const { rows, laneCount } = layoutGraph([mk('m', 'a', 'b'), mk('a', 'base'), mk('b', 'base'), mk('base')]);
  assert.equal(laneCount, 2);
  assert.equal(rows[0].lane, 0);
  assert.equal(rows[0].bottomLinks.length, 2);
  assert.equal(rows[0].bottomLinks[1].to, 1);
  // a and b each occupy their lanes; base converges both
  const baseRow = rows[3];
  assert.equal(baseRow.topLinks.length, 2);
  assert.equal(baseRow.topLinks[0].from, 0);
  assert.equal(baseRow.topLinks[1].from, 1);
  assert.equal(baseRow.lane, 0);
});

test('parallel branches do not share lanes and merged lanes pass through', () => {
  const commits = [
    mk('m', 'a', 'b'), mk('a', 'c'), mk('x', 'x2'), mk('b', 'c'), mk('c'), mk('x2'),
  ];
  const { rows } = layoutGraph(commits);
  // every row's node lane >= 0 and no row links to a negative lane
  for (const r of rows) {
    assert.ok(r.lane >= 0);
    for (const l of r.topLinks) assert.ok(l.from >= 0 && l.to >= 0);
    for (const l of r.bottomLinks) assert.ok(l.from >= 0 && l.to >= 0);
    for (const p of r.passThrough) assert.ok(p >= 0 && p !== r.lane);
  }
  // disconnected root 'x' does not reuse lane 0 while it is still live, so it gets another lane
  const xRow = rows.find((r) => r.sha === 'x')!;
  assert.equal(xRow.lane, 2);
  assert.deepEqual(xRow.passThrough.sort(), [0, 1]);
  const cRow = rows.find((r) => r.sha === 'c')!;
  assert.equal(cRow.topLinks.length, 2);
});
