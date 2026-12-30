import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP
  || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : path.join(os.homedir(), '.git-atlas-test-tmp'));
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-catalog-perf-'));
process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');

const { RepoRegistry } = await import('../server/git/repo-registry.ts');
const { RepoCatalog } = await import('../server/git/catalog.ts');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

test('catalog perf: 1000-repo merge/view stays fast', () => {
  const state = path.join(TMP, 'state');
  const reg = new RepoRegistry(state);
  const root = path.join(TMP, 'root');
  const dirs: string[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const dir = path.join(root, `repo-${String(i).padStart(4, '0')}`);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    dirs.push(dir);
  }
  const records = dirs.map((dir, i) => ({
    path: dir, name: path.basename(dir), kind: 'worktree' as const, mtimeMs: i, discoveredAt: 1000 + i, scanRoot: root,
  }));
  reg.replaceAllDiscovered(records);
  reg.remember(dirs[0], 5000);
  reg.pin(dirs[1], path.basename(dirs[1]), 6000);
  const cat = new RepoCatalog(reg);

  const rawScan = {
    repos: dirs.map((dir, i) => ({ path: dir, name: path.basename(dir), root, mtimeMs: i + 10, kind: 'worktree' as const })),
    visitedDirs: 1001, skipped: 0, complete: true, truncated: false, errors: [],
  };
  // 预热一次，再测稳态 mergeScan（replaceAll）。
  const warmupAdded = cat.mergeScan(rawScan, [root], { replaceAll: true });
  const mergeMs = [0, 1, 2]
    .map(() => time(() => { cat.mergeScan(rawScan, [root], { replaceAll: true }); }))
    .sort((a, b) => a - b)[1];
  const viewMs = time(() => { cat.view(true); });
  const viewCachedMs = time(() => { cat.view(false); });
  console.log(`[catalog-perf] mergeScan=${mergeMs.toFixed(2)}ms view(refresh)=${viewMs.toFixed(2)}ms view(ttl)=${viewCachedMs.toFixed(2)}ms`);
  const view = cat.view();
  assert.equal(view.entries.length, 1000);
  assert.equal(view.entries[0].pinned, true);
  assert.equal(view.entries[0].path, dirs[1]);
  assert.equal(view.entries[1].pinned, false);
  assert.equal(view.entries[1].path, dirs[0]);
  assert.equal(warmupAdded, 0);
  assert.ok(mergeMs < 20, `mergeScan too slow: ${mergeMs}ms`);
  assert.ok(viewMs < 1500, `view too slow: ${viewMs}ms`);

  // 目录内容变化时仍正确写回；新增仓库计入 added，置顶/最近顺序不变。
  rawScan.repos[0].mtimeMs = 424242;
  assert.equal(cat.mergeScan(rawScan, [root], { replaceAll: true }), 0);
  const updated = cat.view().entries.find((e) => e.path === dirs[0]);
  assert.equal(updated?.mtimeMs, 424242);
  const newDir = path.join(root, 'repo-new');
  fs.mkdirSync(path.join(newDir, '.git'), { recursive: true });
  const rawScan2 = {
    ...rawScan,
    repos: [...rawScan.repos.slice(0, 999), { path: newDir, name: 'repo-new', root, mtimeMs: 1, kind: 'worktree' as const }],
  };
  assert.equal(cat.mergeScan(rawScan2, [root], { replaceAll: true }), 1);
  const view2 = cat.view(true);
  assert.equal(view2.entries.length, 1000);
  assert.equal(view2.entries[0].path, dirs[1]);
  assert.equal(view2.entries[1].path, dirs[0]);
  assert.ok(view2.entries.some((e) => e.path === newDir));
  assert.ok(!view2.entries.some((e) => e.path === dirs[999]));
});
