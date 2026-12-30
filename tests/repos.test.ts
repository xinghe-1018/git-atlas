import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// 隔离：必须在加载任何 server 模块之前设置 GIT_ATLAS_HOME 并准备临时目录。
// 扫描根不能位于系统目录（Windows 的 %TEMP% 在 AppData 下会被 ROOT_NOT_ALLOWED 拒绝），
// 因此扫描 fixture 优先放 E:/git-atlas-data/tmp，退回用户主目录下的非 AppData 临时目录。
const SCAN_TMP_BASE = process.env.GIT_ATLAS_TEST_TMP
  || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : path.join(os.homedir(), '.git-atlas-test-tmp'));
fs.mkdirSync(SCAN_TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(SCAN_TMP_BASE, 'git-atlas-repos-test-'));
process.env.GIT_ATLAS_HOME = path.join(TMP, 'default-state');
process.env.GIT_AUTHOR_NAME = 'Atlas Test';
process.env.GIT_AUTHOR_EMAIL = 'atlas@example.com';
process.env.GIT_COMMITTER_NAME = 'Atlas Test';
process.env.GIT_COMMITTER_EMAIL = 'atlas@example.com';

const { RepoRegistry, MAX_DISCOVERED } = await import('../server/git/repo-registry.ts');
const { RepoCatalog } = await import('../server/git/catalog.ts');
const { RepoDiscoveryService } = await import('../server/git/discovery-service.ts');
const repoMod = await import('../server/git/repo.ts');
const { registerRepoRoutes } = await import('../server/routes/repos.ts');
const { registerCoreRoutes } = await import('../server/routes/core.ts');
const { clearJournal, getJournal } = await import('../server/git/exec.ts');
const { normPath, normKey, samePath } = await import('../server/git/repo-paths.ts');

let seq = 0;
const servers: { close: (cb?: () => void) => void }[] = [];

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function mkState(name: string): string {
  const dir = path.join(TMP, `state-${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function mkDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function mkFakeWorktree(name: string): string {
  const dir = mkDir(name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function realRepo(name: string, bare = false): string {
  const dir = path.join(TMP, `${name}-${++seq}${bare ? '.git' : ''}`);
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main', ...(bare ? ['--bare'] : [])]);
  if (!bare) {
    gitSync(dir, ['config', 'user.name', 'Atlas Test']);
    gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
    gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  }
  return dir;
}

interface RawScanResult {
  repos: { path: string; name: string; root: string; mtimeMs: number; kind: 'worktree' | 'bare' }[];
  visitedDirs: number; skipped: number; complete: boolean; truncated: boolean;
  stoppedBy?: 'cancelled' | 'maxDirs' | 'maxMs' | 'maxRepos' | 'error';
  errors: { path: string; message: string }[];
}

function scanResult(over: Partial<RawScanResult> = {}): RawScanResult {
  return { repos: [], visitedDirs: 1, skipped: 0, complete: true, truncated: false, errors: [], ...over };
}

function instantScanner(result: RawScanResult | (() => RawScanResult)) {
  return { scan: async () => (typeof result === 'function' ? result() : result) };
}

function controllableScanner() {
  const pending: { resolve: (r: RawScanResult) => void; reject: (e: unknown) => void; opts: { onUpdate?: (p: { repos: never[]; visitedDirs: number; skipped: number }) => void } }[] = [];
  return {
    pending,
    scanner: {
      scan(opts: { onUpdate?: (p: { repos: never[]; visitedDirs: number; skipped: number }) => void }) {
        return new Promise<RawScanResult>((resolve, reject) => {
          pending.push({ resolve, reject, opts });
          opts.onUpdate?.({ repos: [], visitedDirs: 1, skipped: 0 });
        });
      },
    },
  };
}

async function waitForDone(svc: { get: (id: string) => { status: string } }, id: string, ms = 1500): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (svc.get(id).status !== 'running') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('scan did not finish in time');
}

// ============ A. Registry / Catalog ============

test('registry: repos.json v1 compat, dedupe, cap 50, atomic writes', () => {
  const state = mkState('reg');
  const reg = new RepoRegistry(state);
  const r1 = mkFakeWorktree('r1');
  const r2 = mkFakeWorktree('r2');
  reg.remember(r1, 1000);
  reg.remember(r2, 2000);
  reg.remember(path.join(r1, '.'), 3000);
  let list = reg.listRecent();
  assert.equal(list.length, 2);
  assert.equal(list[0].path, normPath(r1));
  assert.equal(list[0].lastOpened, 3000);
  assert.equal(list[0].exists, true);
  const raw = JSON.parse(fs.readFileSync(path.join(state, 'repos.json'), 'utf8'));
  assert.ok(Array.isArray(raw), 'repos.json 仍是 v1 数组');
  assert.deepEqual(Object.keys(raw[0]).sort(), ['lastOpened', 'name', 'path']);
  assert.equal(fs.readdirSync(state).some((n) => n.endsWith('.tmp')), false, '无 tmp 残留');

  for (let i = 0; i < 55; i++) reg.remember(path.join(TMP, 'bulk', `repo-${i}`), 10_000 + i);
  list = reg.listRecent();
  assert.equal(list.length, 50);
  assert.equal(list[0].lastOpened, 10_054);
  const raw2 = JSON.parse(fs.readFileSync(path.join(state, 'repos.json'), 'utf8'));
  assert.equal(raw2.length, 50);

  // 损坏/缺字段容错
  fs.writeFileSync(path.join(state, 'repos.json'), '{not json', 'utf8');
  assert.deepEqual(reg.listRecent(), []);
  fs.writeFileSync(path.join(state, 'repos.json'), JSON.stringify([
    { path: r1, name: 'old', lastOpened: 1 },
    { path: r1, name: 'new', lastOpened: 5 },
    { path: r2, lastOpened: 'bad' },
    null,
  ]), 'utf8');
  list = reg.listRecent();
  assert.equal(list.length, 1);
  assert.equal(list[0].lastOpened, 5);
  assert.equal(list[0].name, 'new');
});

test('catalog: v1 migration, merge/sources/sort, stat TTL + refresh', () => {
  const state = mkState('cat');
  const reg = new RepoRegistry(state);
  const p = mkFakeWorktree('pinned');
  const r = mkFakeWorktree('recent');
  const d = mkFakeWorktree('discovered');
  const gone = path.join(TMP, 'gone-repo');
  reg.remember(r, 100);
  reg.pin(p, 'pinned', 200);
  reg.pin(gone, 'gone', 300);
  reg.upsertDiscovered([{ path: d, name: 'discovered', kind: 'worktree', mtimeMs: 123, discoveredAt: 50, scanRoot: TMP }]);
  const cat = new RepoCatalog(reg);
  const view = cat.view();
  assert.equal(view.scanRoots.length > 0, true);
  assert.equal(view.scannedAt, null);
  assert.equal(view.truncated, false);
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.entries.map((e) => e.path), [normPath(gone), normPath(p), normPath(r), normPath(d)]);
  const eg = view.entries[0];
  assert.equal(eg.exists, false); assert.equal(eg.kind, 'missing'); assert.equal(eg.openable, false);
  assert.equal(eg.pinned, true); assert.deepEqual(eg.sources, ['pinned']); assert.equal(eg.pinnedAt, 300);
  const ep = view.entries[1];
  assert.equal(ep.kind, 'worktree'); assert.equal(ep.exists, true); assert.equal(ep.isRepo, true); assert.equal(ep.openable, true);
  assert.equal(ep.bare, false); assert.equal(ep.lastOpened, null); assert.deepEqual(ep.sources, ['pinned']);
  assert.equal('mtimeMs' in ep, false);
  const ed = view.entries[3];
  assert.equal(ed.mtimeMs, 123); assert.deepEqual(ed.sources, ['discovered']); assert.equal(ed.lastOpened, null);
  const repos = cat.repos();
  assert.equal(repos.recent.length, 1); assert.equal(repos.pinned.length, 2);

  // 同路径合并：pin + recent
  reg.pin(r, 'recent', 400);
  const merged = cat.entry(r);
  assert.equal(merged?.pinned, true); assert.equal(merged?.lastOpened, 100);
  assert.deepEqual(merged?.sources, ['pinned', 'recent']);

  // stat TTL 与 refresh
  let t = 10_000;
  const cat2 = new RepoCatalog(reg, { now: () => t, statTtlMs: 3000 });
  assert.equal(cat2.entry(d)?.kind, 'worktree');
  fs.rmSync(d, { recursive: true, force: true });
  t += 1000;
  assert.equal(cat2.entry(d)?.kind, 'worktree', 'TTL 内复用分类');
  assert.equal(cat2.entry(d, true)?.kind, 'missing', 'refresh 绕过 TTL');
  t += 3000;
  assert.equal(cat2.entry(d)?.kind, 'missing', 'TTL 过期后重分类');
});

test('catalog: pin/unpin/remove-recent rules and idempotency', () => {
  const state = mkState('pin');
  const reg = new RepoRegistry(state);
  const cat = new RepoCatalog(reg, { now: () => 5000 });
  const repo = mkFakeWorktree('pinrepo');
  const plain = mkDir('plain');
  const file = path.join(TMP, `file-${++seq}.txt`);
  fs.writeFileSync(file, 'x', 'utf8');
  const sub = path.join(repo, 'sub'); fs.mkdirSync(sub, { recursive: true });
  const missing = path.join(TMP, 'missing-repo');

  const e = cat.pin(repo);
  assert.equal(e.pinned, true); assert.equal(e.pinnedAt, 5000); assert.deepEqual(e.sources, ['pinned']);
  for (const bad of [plain, file, sub, missing, '', undefined]) {
    assert.throws(() => cat.pin(bad), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST', 'pin 非法: ' + String(bad));
  }
  // 重复 pin 不重复，更新 pinnedAt
  const catLater = new RepoCatalog(reg, { now: () => 6000 });
  catLater.pin({ path: repo } as unknown);
  assert.equal(reg.listPinned().length, 1);
  assert.equal(reg.listPinned()[0].pinnedAt, 6000);

  // unpin 幂等；未知路径返回 null；仍在 recent 则保留条目
  reg.remember(repo, 7);
  const un = catLater.unpin(repo);
  assert.equal(un?.pinned, false); assert.deepEqual(un?.sources, ['recent']);
  assert.equal(catLater.unpin(repo)?.pinned, false);
  assert.equal(catLater.unpin(path.join(TMP, 'never-known')), null);
  assert.throws(() => catLater.unpin(''), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');

  // discovered 保留；remove-recent 清 recent + pin
  catLater.pin(repo);
  reg.upsertDiscovered([{ path: repo, name: 'pinrepo', kind: 'worktree', mtimeMs: 9, discoveredAt: 1, scanRoot: TMP }]);
  catLater.forget(repo);
  const after = catLater.entry(repo);
  assert.equal(after?.pinned, false); assert.equal(after?.lastOpened, null);
  assert.deepEqual(after?.sources, ['discovered']);
  assert.equal(reg.listPinned().some((x) => samePath(x.path, repo)), false);
  assert.equal(reg.listRecent().some((x) => samePath(x.path, repo)), false);
  assert.doesNotThrow(() => catLater.forget(repo), 'remove-recent 幂等');
  assert.throws(() => catLater.forget(''), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');
});

test('catalog: scan root validation, persistence, removal, derivation', () => {
  const state = mkState('roots');
  const reg = new RepoRegistry(state);
  const cat = new RepoCatalog(reg);
  const root1 = mkDir('root1');
  const root2 = mkDir('root2');
  const plain = mkDir('plain-root');
  const file = path.join(TMP, `root-file-${++seq}.txt`);
  fs.writeFileSync(file, 'x');
  const repoParent = mkDir('parent');
  const repoA = path.join(repoParent, 'repoA'); fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });

  const bad = (input: unknown, code: string) => assert.throws(() => cat.addScanRoots(input), (err: any) => err.status === 400 && err.code === code, `期望 ${code}: ${JSON.stringify(input)}`);
  bad('not-array', 'BAD_REQUEST');
  bad(['relative/path'], 'BAD_ROOT');
  bad([path.join(TMP, 'does-not-exist')], 'BAD_ROOT');
  bad([file], 'BAD_ROOT');
  bad([123], 'BAD_ROOT');
  bad([path.parse(os.homedir()).root], 'ROOT_NOT_ALLOWED');
  bad(['\\\\server\\share'], 'ROOT_NOT_ALLOWED');
  bad(['\\\\?\\C:\\x'], 'ROOT_NOT_ALLOWED');
  if (process.platform === 'win32') bad([path.join(path.parse(os.homedir()).root, 'Windows')], 'ROOT_NOT_ALLOWED');
  else bad(['/usr'], 'ROOT_NOT_ALLOWED');

  assert.deepEqual(cat.addScanRoots([root1, root2]), [normPath(root1), normPath(root2)]);
  const reloaded = new RepoCatalog(new RepoRegistry(state));
  assert.deepEqual(reloaded.effectiveRoots(), [normPath(root1), normPath(root2)]);

  // 合并上限 8
  const more = Array.from({ length: 6 }, (_, i) => mkDir('more' + i));
  assert.equal(cat.addScanRoots(more).length, 8);
  const ninth = mkDir('ninth');
  bad([ninth], 'TOO_MANY_ROOTS');
  assert.equal(cat.effectiveRoots().length, 8, '失败不产生副作用');

  // 移除 root + 其 discovered；recent/pin 保留；其它 root 保留；幂等
  const freshState = mkState('roots-remove');
  const reg2 = new RepoRegistry(freshState);
  const cat2 = new RepoCatalog(reg2);
  const keepRoot = mkDir('keep-root');
  const delRoot = mkDir('del-root');
  const discoveredA = path.join(delRoot, 'a'); const discoveredB = path.join(keepRoot, 'b');
  reg2.upsertDiscovered([
    { path: discoveredA, name: 'a', kind: 'worktree', mtimeMs: 1, discoveredAt: 1, scanRoot: delRoot },
    { path: discoveredB, name: 'b', kind: 'worktree', mtimeMs: 1, discoveredAt: 2, scanRoot: keepRoot },
  ]);
  reg2.pin(discoveredA, 'a', 3);
  reg2.remember(discoveredB, 4);
  cat2.addScanRoots([delRoot, keepRoot]);
  assert.deepEqual(cat2.removeScanRoot(delRoot), [normPath(keepRoot)]);
  assert.deepEqual(reg2.listDiscovered().map((x) => x.path), [normPath(discoveredB)]);
  const view = cat2.view(true);
  const pinnedA = view.entries.find((e) => samePath(e.path, discoveredA));
  assert.ok(pinnedA, 'pin 保留'); assert.equal(pinnedA?.pinned, true);
  assert.equal(pinnedA?.sources.includes('discovered'), false);
  const recentB = view.entries.find((e) => samePath(e.path, discoveredB));
  assert.equal(recentB?.sources.includes('recent'), true);
  assert.equal(recentB?.sources.includes('discovered'), true, '其它 root 的 discovered 保留');
  assert.deepEqual(cat2.removeScanRoot(delRoot), [normPath(keepRoot)], '幂等');
  assert.throws(() => cat2.removeScanRoot(''), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');

  // 派生 roots：recents/pins 的父目录存在、去重、≤5；ensureScanRoots 写回
  const dstate = mkState('derive');
  const dreg = new RepoRegistry(dstate);
  const dcat = new RepoCatalog(dreg);
  assert.deepEqual(dcat.effectiveRoots(), [os.homedir()]);
  dreg.remember(repoA, 1);
  assert.deepEqual(dcat.effectiveRoots(), [normPath(repoParent)]);
  assert.deepEqual(dreg.listScanRoots(), [], 'effectiveRoots 不写盘');
  assert.deepEqual(dcat.ensureScanRoots(), [normPath(repoParent)]);
  assert.deepEqual(dreg.listScanRoots(), [normPath(repoParent)]);
  // 非法/不存在的持久化根加载时丢弃
  const rstate = mkState('roots-reload');
  fs.writeFileSync(path.join(rstate, 'catalog.json'), JSON.stringify({ version: 2, pinned: [], discovered: [], scanRoots: [plain, path.join(TMP, 'vanished-root')], lastScan: null }), 'utf8');
  const rreg = new RepoRegistry(rstate);
  assert.deepEqual(rreg.listScanRoots(), [normPath(plain)]);
});

test('catalog: corruption backup + discovered cap 1000 protects recent/pin', () => {
  const state = mkState('corrupt');
  const catFile = path.join(state, 'catalog.json');
  fs.writeFileSync(catFile, '{broken', 'utf8');
  const reg = new RepoRegistry(state);
  assert.deepEqual(reg.listPinned(), []);
  assert.deepEqual(reg.listDiscovered(), []);
  const repo = mkFakeWorktree('corrupt-repo');
  reg.remember(repo, 1);
  const cat = new RepoCatalog(reg);
  assert.equal(cat.view().entries.length, 1, '损坏 catalog 不影响 recents');
  assert.equal(fs.readFileSync(catFile, 'utf8'), '{broken', '读取不覆盖损坏文件');
  // 下一次写前备份坏文件
  reg.pin(repo, 'corrupt-repo', 2);
  const files = fs.readdirSync(state);
  const corrupt = files.filter((f) => f.startsWith('catalog.json.corrupt-'));
  assert.equal(corrupt.length, 1);
  assert.equal(fs.readFileSync(path.join(state, corrupt[0]), 'utf8'), '{broken');
  const parsed = JSON.parse(fs.readFileSync(catFile, 'utf8'));
  assert.equal(parsed.version, 2);
  // 旧 corrupt 只保留 1 份
  fs.writeFileSync(catFile, JSON.stringify({ version: 1, pinned: [] }), 'utf8');
  reg.addScanRoots([TMP]);
  assert.equal(fs.readdirSync(state).filter((f) => f.startsWith('catalog.json.corrupt-')).length, 1);
  assert.equal(fs.existsSync(catFile), true);
  assert.equal(JSON.parse(fs.readFileSync(catFile, 'utf8')).version, 2);

  // discovered 上限 1000，保护 recent/pin
  const cstate = mkState('cap');
  const creg = new RepoRegistry(cstate);
  const recentRepo = path.join(TMP, 'cap-recent');
  const pinnedRepo = path.join(TMP, 'cap-pinned');
  creg.remember(recentRepo, 1);
  creg.pin(pinnedRepo, 'cap-pinned', 2);
  const records = [{ path: pinnedRepo, name: 'cap-pinned', kind: 'worktree' as const, mtimeMs: 1, discoveredAt: 0, scanRoot: TMP },
    { path: recentRepo, name: 'cap-recent', kind: 'worktree' as const, mtimeMs: 1, discoveredAt: 1, scanRoot: TMP },
    ...Array.from({ length: 1003 }, (_, i) => ({ path: path.join(TMP, 'cap', `d-${i}`), name: `d-${i}`, kind: 'worktree' as const, mtimeMs: 1, discoveredAt: 10 + i, scanRoot: TMP }))];
  creg.upsertDiscovered(records);
  const got = creg.listDiscovered();
  assert.equal(got.length, MAX_DISCOVERED);
  assert.equal(got.some((x) => x.path === normPath(pinnedRepo)), true, 'pinned 不被淘汰');
  assert.equal(got.some((x) => x.path === normPath(recentRepo)), true, 'recent 不被淘汰');
  assert.equal(got.some((x) => x.path === path.join(TMP, 'cap', 'd-0')), false, '最旧非保护项被淘汰');
  assert.equal(got.some((x) => x.path === path.join(TMP, 'cap', 'd-2')), false);
  assert.equal(got.some((x) => x.path === path.join(TMP, 'cap', 'd-4')), false);
  assert.equal(got.some((x) => x.path === path.join(TMP, 'cap', 'd-5')), true);
});

// ============ B. requireRepo / init ============

test('requireRepo: whitelist union (recent|pin|discovered), subdir, forget, bare init rejected', async () => {
  const state = mkState('guard');
  process.env.GIT_ATLAS_HOME = state;
  const reg = new RepoRegistry(state);
  const a = mkFakeWorktree('guard-recent');
  const b = mkFakeWorktree('guard-pinned');
  const c = mkFakeWorktree('guard-discovered');
  const unknown = mkFakeWorktree('guard-unknown');
  reg.remember(a, 1);
  reg.pin(b, 'guard-pinned', 2);
  reg.upsertDiscovered([{ path: c, name: 'guard-discovered', kind: 'worktree', mtimeMs: 1, discoveredAt: 1, scanRoot: TMP }]);

  assert.equal(await repoMod.requireRepo(a), normPath(a));
  assert.equal(await repoMod.requireRepo(b), normPath(b));
  assert.equal(await repoMod.requireRepo(c), normPath(c));
  await assert.rejects(() => repoMod.requireRepo(unknown), (err: any) => err.status === 400 && err.code === 'REPO_NOT_OPEN');
  await assert.rejects(() => repoMod.requireRepo(path.join(TMP, 'no-such-dir')), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');
  await assert.rejects(() => repoMod.requireRepo(''), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');

  // open 任意存在的 worktree（含子目录）→ 返回 top 并 remember；requireRepo 仍只认精确 top
  const real = realRepo('guard-real');
  const sub = path.join(real, 'nested', 'dir');
  fs.mkdirSync(sub, { recursive: true });
  const opened = await repoMod.openRepo(sub);
  assert.equal(opened.path, normPath(real));
  assert.equal(reg.listRecent().some((r) => samePath(r.path, real)), true, 'open 后进入 recents');
  assert.equal(await repoMod.requireRepo(real), normPath(real));
  await assert.rejects(() => repoMod.requireRepo(sub), (err: any) => err.status === 400 && err.code === 'REPO_NOT_OPEN', '子目录不因 top 已登记而放行');

  // forget 清 recent+pin 后 requireRepo 拒绝；discovered 仍在时仍可访问
  repoMod.forgetRepo(a);
  await assert.rejects(() => repoMod.requireRepo(a), (err: any) => err.status === 400 && err.code === 'REPO_NOT_OPEN');
  reg.pin(c, 'guard-discovered', 3);
  repoMod.forgetRepo(c);
  assert.equal(await repoMod.requireRepo(c), normPath(c), 'discovered 来源仍放行');
  repoMod.forgetRepo(real);
  await assert.rejects(() => repoMod.requireRepo(real), (err: any) => err.status === 400 && err.code === 'REPO_NOT_OPEN');

  // init bare:true 在 git/写盘前拒绝
  const barePath = path.join(TMP, 'would-be-bare');
  await assert.rejects(() => repoMod.initRepo({ path: barePath, bare: true }), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST' && /裸仓库/.test(err.message));
  assert.equal(fs.existsSync(barePath), false, '未创建目录');
  assert.equal(fs.existsSync(path.join(state, 'repos.json')) && JSON.parse(fs.readFileSync(path.join(state, 'repos.json'), 'utf8')).some((r: any) => samePath(r.path, barePath)), false, '未写注册表');

  // 正常 init
  const initPath = path.join(TMP, 'guard-init');
  const info = await repoMod.initRepo({ path: initPath, initialBranch: 'main' });
  assert.equal(info.path, normPath(initPath));
  assert.equal(info.branch, 'main');
  assert.equal(reg.listRecent().some((r) => samePath(r.path, initPath)), true);
  assert.equal(await repoMod.requireRepo(initPath), normPath(initPath));
});

// ============ C. Discovery service ============

test('discovery: parameter validation', async () => {
  const state = mkState('disc-val');
  const cat = new RepoCatalog(new RepoRegistry(state));
  const ctrl = controllableScanner();
  const svc = new RepoDiscoveryService({ catalog: cat, scanner: ctrl.scanner, defaultWaitMs: 0 });
  const root = mkDir('disc-val-root');
  const codeIs = (code: string) => (err: any) => err.status === 400 && err.code === code;
  await assert.rejects(() => svc.start({ roots: [root], depth: -1 }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: [root], depth: 7 }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: [root], depth: 1.5 }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: [root], mode: 'x' }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: [root], waitMs: 'x' }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: 'x' }), codeIs('BAD_REQUEST'));
  await assert.rejects(() => svc.start({ roots: ['relative/path'] }), codeIs('BAD_ROOT'));
  await assert.rejects(() => svc.start({ roots: [path.parse(os.homedir()).root] }), codeIs('ROOT_NOT_ALLOWED'));
  await assert.rejects(() => svc.start('nope' as unknown), codeIs('BAD_REQUEST'));
  assert.equal(ctrl.pending.length, 0, '校验失败不启动扫描');
  // waitMs 负值钳制为 0 → 立即返回 running
  const r = await svc.start({ roots: [root], depth: 0, waitMs: -50 });
  assert.equal(r.status, 'running');
  assert.equal(ctrl.pending.length, 1);
  svc.dispose();
  ctrl.pending[0].resolve(scanResult({ stoppedBy: 'cancelled', complete: false, truncated: true }));
  await new Promise((res) => setTimeout(res, 10));
});

test('discovery: running/reuse/SCAN_BUSY/cancel/old worker isolation', async () => {
  const state = mkState('disc-run');
  const reg = new RepoRegistry(state);
  const cat = new RepoCatalog(reg);
  const ctrl = controllableScanner();
  const svc = new RepoDiscoveryService({ catalog: cat, scanner: ctrl.scanner, defaultWaitMs: 0 });
  const root = mkDir('disc-run-root');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const rootKey = [root];

  const r1 = await svc.start({ roots: rootKey, depth: 1, mode: 'quick', waitMs: 0 });
  assert.equal(r1.status, 'running'); assert.equal(r1.scanId.startsWith('scan_'), true); assert.equal(r1.reused, undefined);
  assert.equal(ctrl.pending.length, 1);
  assert.equal(svc.activeScanId, r1.scanId);
  // 同 key 复用
  const r2 = await svc.start({ roots: [root + path.sep], depth: 1, mode: 'quick', waitMs: 0 });
  assert.equal(r2.scanId, r1.scanId); assert.equal(r2.reused, true); assert.equal(ctrl.pending.length, 1);
  // 不同 key → 409 SCAN_BUSY + scanId
  await assert.rejects(() => svc.start({ roots: rootKey, depth: 2, mode: 'quick', waitMs: 0 }), (err: any) => err.status === 409 && err.code === 'SCAN_BUSY' && err.scanId === r1.scanId);
  await assert.rejects(() => svc.start({ roots: [mkDir('other-root')], depth: 1, mode: 'quick', waitMs: 0 }), (err: any) => err.status === 409 && err.code === 'SCAN_BUSY');

  // 取消：立即 cancelled；不合并、不写 lastScan
  const cancelled = svc.cancel(r1.scanId);
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.complete, false); assert.equal(cancelled.truncated, true);
  assert.equal(cancelled.stoppedBy, 'cancelled'); assert.equal(cancelled.scannedAt, null); assert.equal(cancelled.added, 0);
  assert.equal(svc.activeScanId, null);
  assert.equal(svc.get(r1.scanId).status, 'cancelled');
  assert.equal(svc.cancel(r1.scanId).status, 'cancelled', '终态再取消不变');

  // 取消后可开新扫描；旧 worker 完成不覆盖 active/不合并
  const r4 = await svc.start({ roots: rootKey, depth: 1, mode: 'quick', waitMs: 0 });
  assert.notEqual(r4.scanId, r1.scanId); assert.equal(r4.status, 'running');
  assert.equal(ctrl.pending.length, 2);
  assert.equal(svc.activeScanId, r4.scanId);
  const repoA = path.join(root, 'a');
  ctrl.pending[0].resolve(scanResult({ repos: [{ path: repoA, name: 'a', root, mtimeMs: 1, kind: 'worktree' }] }));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(svc.get(r1.scanId).status, 'cancelled', '旧作业保持 cancelled');
  assert.equal(reg.listDiscovered().length, 0, '旧作业未合并');
  assert.equal(reg.getLastScan(), null, '旧作业未写 lastScan');
  assert.equal(svc.activeScanId, r4.scanId, '旧 worker 未覆盖 active');
  assert.equal(svc.get(r4.scanId).status, 'running');

  // 新作业自然完成
  ctrl.pending[1].resolve(scanResult({ repos: [{ path: repoA, name: 'a', root, mtimeMs: 1, kind: 'worktree' }], visitedDirs: 3, skipped: 1 }));
  await waitForDone(svc, r4.scanId);
  const done = svc.get(r4.scanId);
  assert.equal(done.status, 'done'); assert.equal(done.complete, true); assert.equal(done.truncated, false);
  assert.equal(done.added, 1); assert.ok(done.scannedAt); assert.equal(done.visitedDirs, 3); assert.equal(done.skipped, 1);
  assert.equal(reg.listDiscovered().length, 1);
  assert.equal(reg.getLastScan()?.scannedAt, done.scannedAt);
  assert.equal(svc.activeScanId, null);

  // 未知/过期 → 404 SCAN_NOT_FOUND
  assert.throws(() => svc.get('scan_nope'), (err: any) => err.status === 404 && err.code === 'SCAN_NOT_FOUND');
  assert.throws(() => svc.cancel('scan_nope'), (err: any) => err.status === 404 && err.code === 'SCAN_NOT_FOUND');

  // 省略 roots 时用已持久化 roots（不落到 homedir）
  assert.deepEqual(reg.listScanRoots(), [normPath(root)]);
  const r5 = await svc.start({ waitMs: 0 });
  assert.deepEqual(r5.roots, [normPath(root)]);
  await svc.cancel(r5.scanId);
  ctrl.pending[2].resolve(scanResult({ stoppedBy: 'cancelled', complete: false, truncated: true }));
  await new Promise((res) => setTimeout(res, 10));
});

test('discovery: truncated upsert vs natural replace; fatal error no merge/no mark', async () => {
  const state = mkState('disc-merge');
  const reg = new RepoRegistry(state);
  const cat = new RepoCatalog(reg, { now: () => 12_345 });
  const rootA = mkDir('merge-rootA');
  const rootB = mkDir('merge-rootB');
  const oldA = path.join(rootA, 'oldA'); const newA = path.join(rootA, 'newA'); const newA2 = path.join(rootA, 'newA2');
  const otherB = path.join(rootB, 'otherB');
  reg.upsertDiscovered([
    { path: oldA, name: 'oldA', kind: 'worktree', mtimeMs: 1, discoveredAt: 1, scanRoot: rootA },
    { path: otherB, name: 'otherB', kind: 'worktree', mtimeMs: 1, discoveredAt: 2, scanRoot: rootB },
  ]);
  const keepPin = path.join(rootA, 'pinnedMissing');
  reg.pin(keepPin, 'pinnedMissing', 1);
  cat.addScanRoots([rootA]);

  // 1) 预算截断：done, complete=false, truncated=true, stoppedBy=maxDirs；只 upsert
  const res1 = scanResult({
    complete: false, truncated: true, stoppedBy: 'maxDirs',
    repos: [{ path: newA, name: 'newA', root: rootA, mtimeMs: 111, kind: 'worktree' }],
    visitedDirs: 5, skipped: 2, errors: [{ path: rootA, message: 'EACCES' }],
  });
  const svc1 = new RepoDiscoveryService({ catalog: cat, scanner: instantScanner(res1) });
  const s1 = await svc1.start({ roots: [rootA], depth: 2, mode: 'quick', waitMs: 1000 });
  assert.equal(s1.status, 'done'); assert.equal(s1.complete, false); assert.equal(s1.truncated, true); assert.equal(s1.stoppedBy, 'maxDirs');
  assert.equal(s1.added, 1); assert.equal(s1.errors.length, 1); assert.ok(s1.scannedAt);
  let paths = reg.listDiscovered().map((x) => x.path);
  assert.equal(paths.includes(normPath(oldA)), true, '截断不删除旧 discovered');
  assert.equal(paths.includes(normPath(newA)), true);
  assert.equal(paths.includes(normPath(otherB)), true, '其它 root 保留');
  const last1 = reg.getLastScan();
  assert.equal(last1?.complete, false); assert.equal(last1?.truncated, true); assert.equal(last1?.errors[0].message, 'EACCES');

  // 2) 自然完成：replace 该 root 的 discovered；其它 root 保留；pin 缺失仍显示；added 只算新路径
  const res2 = scanResult({ repos: [{ path: newA2, name: 'newA2', root: rootA, mtimeMs: 222, kind: 'worktree' }] });
  const svc2 = new RepoDiscoveryService({ catalog: cat, scanner: instantScanner(res2) });
  const s2 = await svc2.start({ roots: [rootA], depth: 2, mode: 'quick', waitMs: 1000 });
  assert.equal(s2.status, 'done'); assert.equal(s2.complete, true); assert.equal(s2.truncated, false);
  assert.equal(s2.added, 1);
  paths = reg.listDiscovered().map((x) => x.path);
  assert.equal(paths.includes(normPath(oldA)), false, '自然完成删除消失的 oldA');
  assert.equal(paths.includes(normPath(newA)), false);
  assert.equal(paths.includes(normPath(newA2)), true);
  assert.equal(paths.includes(normPath(otherB)), true);
  const view = cat.view(true);
  assert.equal(view.entries.some((e) => samePath(e.path, keepPin) && e.pinned && e.kind === 'missing'), true);
  assert.equal(view.scannedAt, s2.scannedAt);
  assert.equal(view.truncated, false); assert.deepEqual(view.errors, []);

  // 3) 致命错误：done + stoppedBy=error；不合并、不写 lastScan；错误脱敏
  const lastBefore = reg.getLastScan();
  const failing = { scan: async () => { throw new Error('boom /secret/path\n    at stack line'); } };
  const svc3 = new RepoDiscoveryService({ catalog: cat, scanner: failing });
  const s3 = await svc3.start({ roots: [rootA], depth: 2, mode: 'quick', waitMs: 1000 });
  assert.equal(s3.status, 'done'); assert.equal(s3.complete, false); assert.equal(s3.truncated, true); assert.equal(s3.stoppedBy, 'error');
  assert.equal(s3.scannedAt, null); assert.equal(s3.added, 0);
  assert.equal(s3.errors.length >= 1, true); assert.match(s3.errors[s3.errors.length - 1].message, /^boom /);
  assert.equal(/\n\s+at /.test(s3.errors[s3.errors.length - 1].message), false, '无堆栈');
  assert.deepEqual(reg.listDiscovered().map((x) => x.path), paths, '错误不合并');
  assert.deepEqual(reg.getLastScan(), lastBefore, '错误不写 lastScan');

  // 4) scanner 返回 stoppedBy:'error' 同样不合并
  const s4 = await new RepoDiscoveryService({ catalog: cat, scanner: instantScanner(scanResult({ complete: false, truncated: true, stoppedBy: 'error', repos: [{ path: path.join(rootA, 'err'), name: 'err', root: rootA, mtimeMs: 1, kind: 'worktree' }], errors: [] })) }).start({ roots: [rootA], depth: 2, mode: 'quick', waitMs: 1000 });
  assert.equal(s4.status, 'done'); assert.equal(s4.stoppedBy, 'error'); assert.equal(s4.scannedAt, null);
  assert.deepEqual(reg.listDiscovered().map((x) => x.path), paths);
  assert.deepEqual(reg.getLastScan(), lastBefore);
});

test('discovery: retention keeps last 5 terminal jobs within 10 minutes', async () => {
  const state = mkState('disc-ret');
  const cat = new RepoCatalog(new RepoRegistry(state));
  const root = mkDir('ret-root');
  let t = 1_000_000;
  const svc = new RepoDiscoveryService({ catalog: cat, scanner: instantScanner(scanResult()), now: () => t });
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const s = await svc.start({ roots: [root], depth: 0, mode: 'quick', waitMs: 1000 });
    assert.equal(s.status, 'done');
    ids.push(s.scanId);
  }
  assert.throws(() => svc.get(ids[0]), (err: any) => err.status === 404 && err.code === 'SCAN_NOT_FOUND', '第 6 个终态后最旧被逐出');
  for (const id of ids.slice(1)) assert.equal(svc.get(id).status, 'done');
  t += 10 * 60_000 + 1;
  assert.throws(() => svc.get(ids[5]), (err: any) => err.status === 404 && err.code === 'SCAN_NOT_FOUND', '终态 10 分钟后过期');
});

test('discovery: scope=all scans every machine root with wide budgets and replaces discovered', async () => {
  const state = mkState('disc-all');
  const reg = new RepoRegistry(state);
  const cat = new RepoCatalog(reg);
  const oldRoot = mkDir('all-old-root');
  const oldRepo = mkFakeWorktree('all-old-repo');
  reg.upsertDiscovered([{ path: oldRepo, name: 'old-repo', kind: 'worktree', mtimeMs: 1, discoveredAt: 1, scanRoot: oldRoot }]);
  const driveA = mkDir('all-drive-a');
  const driveB = mkDir('all-drive-b');
  const repoA = path.join(driveA, 'proj-a');
  fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
  const repoB = mkFakeWorktree('proj-b');
  let seen: any = null;
  const scanner = {
    scan: async (opts: any) => {
      seen = opts;
      return scanResult({ repos: [
        { path: repoA, name: 'proj-a', root: driveA, mtimeMs: 1, kind: 'worktree' },
        { path: repoB, name: 'proj-b', root: driveB, mtimeMs: 1, kind: 'worktree' },
      ] });
    },
  };
  const svc = new RepoDiscoveryService({ catalog: cat, scanner, machineRoots: () => [driveA, driveB] });
  const s = await svc.start({ scope: 'all', waitMs: 1000 });
  assert.equal(s.status, 'done');
  assert.equal(s.scope, 'all');
  assert.equal(seen.mode, 'full');
  assert.equal(seen.depth, 8);
  assert.deepEqual(seen.roots, [normPath(driveA), normPath(driveB)]);
  assert.deepEqual(seen.limits, { maxDirs: 300000, maxMs: 120000, maxRepos: 5000 });
  assert.equal(seen.maxDepthLimit, 8);
  assert.equal(s.added, 2);
  const view = cat.view(true);
  assert.equal(view.scanScope, 'all');
  assert.ok(view.scannedAt);
  assert.deepEqual(view.entries.map((e) => e.path).sort(), [normPath(repoA), normPath(repoB)].sort(), '全盘成功扫描整体替换 discovered');
  assert.equal(reg.listScanRoots().length, 0, '全盘扫描不改写 scanRoots');
  await assert.rejects(() => svc.start({ scope: 'all', roots: [driveA] }), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');
  await assert.rejects(() => svc.start({ scope: 'disk' }), (err: any) => err.status === 400 && err.code === 'BAD_REQUEST');
  // 普通 roots 扫描仍记录 scope=roots，并只替换该 root 的 discovered（全盘结果中其它盘记录保留）
  const s2 = await svc.start({ roots: [driveA], depth: 0, waitMs: 1000 });
  assert.equal(s2.scope, 'roots');
  assert.equal(cat.view(true).scanScope, 'roots');
  const paths = cat.view(true).entries.map((e) => e.path);
  assert.equal(paths.includes(normPath(repoA)), true);
  assert.equal(paths.includes(normPath(repoB)), true, 'roots 扫描不删除其它 root 的记录');
  svc.dispose();
});

// ============ D. Routes integration ============

test('routes: catalog/pin/scan/remove-recent + core preserved, catalog does zero git', async () => {
  const state = mkState('routes');
  process.env.GIT_ATLAS_HOME = state;
  const root = mkDir('routes-root');
  const alpha = path.join(root, 'alpha'); fs.mkdirSync(alpha, { recursive: true }); gitSync(alpha, ['init', '-b', 'main']); gitSync(alpha, ['config', 'user.name', 'Atlas Test']); gitSync(alpha, ['config', 'user.email', 'atlas@example.com']);
  const beta = path.join(root, 'beta'); fs.mkdirSync(beta, { recursive: true }); gitSync(beta, ['init', '-b', 'main']);
  const bare = path.join(root, 'bare.git'); fs.mkdirSync(bare, { recursive: true }); gitSync(bare, ['init', '--bare']);
  const subAlpha = path.join(alpha, 'sub'); fs.mkdirSync(subAlpha, { recursive: true });

  const app = express();
  app.use(express.json());
  registerCoreRoutes(app);
  registerRepoRoutes(app);
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err && typeof err === 'object' && typeof err.status === 'number') {
      const { name: _n, message, stack: _s, status, ...extra } = err;
      res.status(status).json({ ...extra, error: message });
    } else {
      res.status(500).json({ error: 'INTERNAL' });
    }
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() as any };
  };

  let r = await call('GET', '/api/repos');
  assert.equal(r.status, 200); assert.deepEqual(r.data, { recent: [], pinned: [] });

  // open 任意已有 worktree → {repo,status}；进入 recents
  r = await call('POST', '/api/repos/open', { path: alpha });
  assert.equal(r.status, 200); assert.equal(r.data.repo.path, normPath(alpha)); assert.equal(r.data.status.clean, true);
  r = await call('GET', '/api/repos');
  assert.equal(r.data.recent.length, 1); assert.equal(r.data.recent[0].path, normPath(alpha)); assert.deepEqual(r.data.pinned, []);

  // pin / unpin / 校验
  r = await call('POST', '/api/repos/pin', { path: alpha });
  assert.equal(r.status, 200); assert.equal(r.data.ok, true); assert.equal(r.data.entry.pinned, true); assert.deepEqual(r.data.entry.sources, ['pinned', 'recent']);
  r = await call('POST', '/api/repos/pin', { path: beta });
  assert.equal(r.status, 200); assert.equal(r.data.entry.pinned, true); assert.deepEqual(r.data.entry.sources, ['pinned']);
  r = await call('POST', '/api/repos/pin', { path: subAlpha });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');
  r = await call('POST', '/api/repos/pin', { path: path.join(root, 'nope') });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');
  r = await call('POST', '/api/repos/pin', {});
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');

  // catalog：派生 roots、无扫描信息
  r = await call('GET', '/api/repos/catalog');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.scanRoots, [normPath(root)]);
  assert.equal(r.data.scannedAt, null); assert.equal(r.data.truncated, false); assert.deepEqual(r.data.errors, []);
  // 同为 pinned：beta 后置顶（pinnedAt 更大）排前
  assert.deepEqual(r.data.entries.map((e: any) => path.basename(e.path)), ['beta', 'alpha']);
  assert.equal(r.data.entries[0].pinned, true);

  // scan：真实 scanner；added 只计新条目（bare.git），alpha/beta 已知
  r = await call('POST', '/api/repos/scan', { roots: [root], mode: 'quick', depth: 2, waitMs: 5000 });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'done'); assert.equal(r.data.complete, true); assert.equal(r.data.truncated, false);
  assert.deepEqual(r.data.roots, [normPath(root)]); assert.equal(r.data.errors.length, 0);
  assert.ok(r.data.scannedAt); assert.equal(r.data.added, 1);
  const names = r.data.repos.map((x: any) => path.basename(x.path)).sort();
  assert.deepEqual(names, ['alpha', 'bare.git', 'beta']);
  const bareRepo = r.data.repos.find((x: any) => path.basename(x.path) === 'bare.git');
  assert.equal(bareRepo.kind, 'bare'); assert.equal(bareRepo.root, normPath(root));
  const scanId = r.data.scanId;

  r = await call('GET', '/api/repos/scan/' + scanId);
  assert.equal(r.status, 200); assert.equal(r.data.scanId, scanId); assert.equal(r.data.status, 'done');
  r = await call('DELETE', '/api/repos/scan/' + scanId);
  assert.equal(r.status, 200); assert.equal(r.data.status, 'done');
  r = await call('GET', '/api/repos/scan/scan_unknown');
  assert.equal(r.status, 404); assert.equal(r.data.code, 'SCAN_NOT_FOUND'); assert.equal(r.data.error, '扫描任务不存在');
  r = await call('DELETE', '/api/repos/scan/scan_unknown');
  assert.equal(r.status, 404); assert.equal(r.data.code, 'SCAN_NOT_FOUND');
  r = await call('POST', '/api/repos/scan', { roots: [root], depth: 9 });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');
  r = await call('POST', '/api/repos/scan', { roots: ['relative/x'] });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_ROOT');
  r = await call('POST', '/api/repos/scan', { roots: ['\\\\server\\share'] });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'ROOT_NOT_ALLOWED');

  // catalog 合并结果：bare 不可打开；alpha/beta 含 discovered 来源；scannedAt/lastScan 生效
  clearJournal();
  r = await call('GET', '/api/repos/catalog?refresh=1');
  assert.equal(r.status, 200);
  assert.equal(getJournal().length, 0, 'catalog 不调用 git');
  const byName = new Map<string, any>(r.data.entries.map((e: any) => [path.basename(e.path), e]));
  const eBare = byName.get('bare.git');
  assert.equal(eBare.kind, 'bare'); assert.equal(eBare.bare, true); assert.equal(eBare.isRepo, false); assert.equal(eBare.openable, false);
  assert.deepEqual(eBare.sources, ['discovered']); assert.equal(typeof eBare.mtimeMs, 'number');
  assert.deepEqual(byName.get('alpha').sources, ['pinned', 'recent', 'discovered']);
  assert.deepEqual(byName.get('beta').sources, ['pinned', 'discovered']);
  assert.equal(byName.has('sub'), false, '子目录不作为仓库条目');
  assert.equal(r.data.scannedAt, r.data.entries.length ? r.data.scannedAt : null);
  assert.ok(r.data.scannedAt); assert.equal(r.data.truncated, false);

  // unpin alpha → 仍 recent+discovered；remove-recent → 仍 discovered（保留）
  r = await call('POST', '/api/repos/unpin', { path: alpha });
  assert.equal(r.status, 200); assert.deepEqual(r.data.entry.sources, ['recent', 'discovered']); assert.equal(r.data.entry.pinned, false);
  r = await call('POST', '/api/repos/remove-recent', { path: alpha });
  assert.equal(r.status, 200); assert.deepEqual(r.data, { ok: true });
  r = await call('GET', '/api/repos/catalog?refresh=1');
  assert.deepEqual(r.data.entries.find((e: any) => path.basename(e.path) === 'alpha').sources, ['discovered']);
  // discovered 来源可 requireRepo（alpha 是真仓库）
  r = await call('GET', '/api/repo/info?repo=' + encodeURIComponent(alpha));
  assert.equal(r.status, 200); assert.equal(r.data.path, normPath(alpha));
  r = await call('GET', '/api/repo/snapshot?repo=' + encodeURIComponent(alpha) + '&fresh=1');
  assert.equal(r.status, 200); assert.equal(r.data.clean, true);

  // scan-roots/remove：删 root 与其 discovered；recent/pin 保留；其余 root 不动
  r = await call('POST', '/api/repos/scan-roots/remove', { root });
  assert.equal(r.status, 200); assert.deepEqual(r.data, { ok: true, scanRoots: [] });
  r = await call('GET', '/api/repos/catalog?refresh=1');
  const namesAfter = r.data.entries.map((e: any) => path.basename(e.path));
  assert.equal(namesAfter.includes('bare.git'), false, 'discovered 随 root 移除');
  assert.equal(namesAfter.includes('alpha'), false, '无 recent/pin/discovered 来源后消失');
  const betaAfter = r.data.entries.find((e: any) => path.basename(e.path) === 'beta');
  assert.ok(betaAfter, 'pin 保留'); assert.equal(betaAfter.pinned, true); assert.deepEqual(betaAfter.sources, ['pinned']);
  r = await call('GET', '/api/repo/info?repo=' + encodeURIComponent(alpha));
  assert.equal(r.status, 400); assert.equal(r.data.code, 'REPO_NOT_OPEN');
  // remove-recent 清 pin：beta 无来源后从目录消失；幂等
  r = await call('POST', '/api/repos/remove-recent', { path: beta });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/repos/remove-recent', { path: beta });
  assert.equal(r.status, 200);
  r = await call('GET', '/api/repos/catalog?refresh=1');
  assert.equal(r.data.entries.length, 0);
  r = await call('POST', '/api/repos/unpin', { path: path.join(root, 'never') });
  assert.equal(r.status, 200); assert.equal(r.data.entry, null);
  r = await call('POST', '/api/repos/unpin', {});
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');
  r = await call('POST', '/api/repos/scan-roots/remove', {});
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST');

  // init bare:true → 400 before git；正常 init → {repo,status}
  const barePath = path.join(TMP, 'routes-bare-rejected');
  r = await call('POST', '/api/repos/init', { path: barePath, bare: true });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'BAD_REQUEST'); assert.match(r.data.error, /裸仓库/);
  assert.equal(fs.existsSync(barePath), false);
  const initPath = path.join(TMP, 'routes-init');
  r = await call('POST', '/api/repos/init', { path: initPath, initialBranch: 'main' });
  assert.equal(r.status, 200); assert.equal(r.data.repo.path, normPath(initPath)); assert.equal(r.data.status.repo.path, normPath(initPath));
  r = await call('GET', '/api/repos');
  assert.equal(r.data.recent.some((x: any) => samePath(x.path, initPath)), true);
});
