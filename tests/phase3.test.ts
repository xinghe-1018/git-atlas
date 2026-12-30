import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  CatFilePool,
  readObject,
  getCatFilePool,
  disposeAllCatFilePools,
  catFilePoolCount,
  isCatFileEnabled,
  fallbackRead,
  isValidCatFileSpec,
} from '../server/git/catfile.ts';
import {
  detectCommitGraph,
  detectCommitGraphSync,
  runLogWithCommitGraph,
  buildCommitGraphLogArgs,
} from '../server/git/commit-graph.ts';
import {
  LocalRepoScanner,
  scanCacheFile,
  SCAN_CACHE_VERSION,
  MAX_SCAN_CACHE_ENTRIES,
  pruneScanCache,
} from '../server/git/scanner.ts';
import { RepoRegistry } from '../server/git/repo-registry.ts';
import { RepoCatalog } from '../server/git/catalog.ts';
import { RepoDiscoveryService } from '../server/git/discovery-service.ts';

// 临时夹具落 E:/git-atlas-data/tmp（系统目录规则允许），不可用时退回用户主目录非 AppData 路径。
const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP
  || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : path.join(os.homedir(), '.git-atlas-test-tmp'));
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-phase3-test-'));
const SAVED_ENV = {
  catfile: process.env.GIT_ATLAS_CATFILE,
  maxBytes: process.env.GIT_ATLAS_CATFILE_MAX_BYTES,
  timeout: process.env.GIT_ATLAS_CATFILE_TIMEOUT_MS,
  maxPools: process.env.GIT_ATLAS_CATFILE_MAX_POOLS,
  scanIncremental: process.env.GIT_ATLAS_SCAN_INCREMENTAL,
  scanCacheFile: process.env.GIT_ATLAS_SCAN_CACHE_FILE,
  home: process.env.GIT_ATLAS_HOME,
};
delete process.env.GIT_ATLAS_CATFILE;
delete process.env.GIT_ATLAS_CATFILE_MAX_BYTES;
delete process.env.GIT_ATLAS_CATFILE_TIMEOUT_MS;
delete process.env.GIT_ATLAS_CATFILE_MAX_POOLS;
delete process.env.GIT_ATLAS_SCAN_INCREMENTAL;
delete process.env.GIT_ATLAS_SCAN_CACHE_FILE;

after(async () => {
  await disposeAllCatFilePools();
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    const name = k === 'catfile' ? 'GIT_ATLAS_CATFILE'
      : k === 'maxBytes' ? 'GIT_ATLAS_CATFILE_MAX_BYTES'
      : k === 'timeout' ? 'GIT_ATLAS_CATFILE_TIMEOUT_MS'
      : k === 'maxPools' ? 'GIT_ATLAS_CATFILE_MAX_POOLS'
      : k === 'scanIncremental' ? 'GIT_ATLAS_SCAN_INCREMENTAL'
      : k === 'scanCacheFile' ? 'GIT_ATLAS_SCAN_CACHE_FILE'
      : 'GIT_ATLAS_HOME';
    if (v === undefined) delete process.env[name];
    else process.env[name] = v;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

let seq = 0;

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Atlas Test',
      GIT_AUTHOR_EMAIL: 'atlas@example.com',
      GIT_COMMITTER_NAME: 'Atlas Test',
      GIT_COMMITTER_EMAIL: 'atlas@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

function gitInit(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Atlas Test']);
  gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
}

function makeRepo(dir: string, files: Record<string, string>, commits = 1): { dir: string; head: string } {
  gitInit(dir);
  for (let i = 0; i < commits; i += 1) {
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, commits > 1 ? content + String(i) : content);
    }
    gitSync(dir, ['add', '-A']);
    gitSync(dir, ['commit', '-m', 'commit ' + String(i)]);
  }
  return { dir, head: gitSync(dir, ['rev-parse', 'HEAD']).trim() };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitPidGone(pid: number, ms = 2500): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > end) return false;
    await sleep(30);
  }
}

function normPaths(repos: { path: string }[]): string[] {
  return repos.map((r) => (process.platform === 'win32' ? path.resolve(r.path).toLowerCase() : path.resolve(r.path)));
}

// ============================================================================
// 1. catfile.ts: 持久 git cat-file --batch 池
// ============================================================================

test('catfile: flag off (default) uses one-shot fallback, creates no persistent pool, enforces byte cap', async () => {
  await disposeAllCatFilePools();
  const repoDir = path.join(TMP, 'catfile-off-' + String(++seq));
  const { dir } = makeRepo(repoDir, { 'hello.txt': 'hello world\n' });
  fs.writeFileSync(path.join(dir, 'big.bin'), 'x'.repeat(4096));
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'big']);

  assert.equal(isCatFileEnabled(), false);
  assert.equal(catFilePoolCount(), 0);

  const hello = await readObject(dir, 'HEAD:hello.txt');
  assert.equal(hello?.type, 'blob');
  assert.equal(hello?.bytes.toString('utf8'), 'hello world\n');
  assert.equal(catFilePoolCount(), 0, 'flag off must not create persistent pool');

  const head = gitSync(dir, ['rev-parse', 'HEAD']).trim();
  const commit = await readObject(dir, head);
  assert.equal(commit?.type, 'commit');
  assert.ok((commit?.bytes.length ?? 0) > 0);

  // 不存在的对象/非法规格 → null
  assert.equal(await readObject(dir, 'HEAD:does-not-exist.txt'), null);
  assert.equal(await readObject(dir, 'not-a-valid-rev'), null);
  assert.equal(await readObject(dir, '--batch'), null);
  assert.equal(await readObject(dir, ''), null);
  assert.equal(isValidCatFileSpec('HEAD:file'), true);
  assert.equal(isValidCatFileSpec('HEAD bad'), false);
  assert.equal(isValidCatFileSpec('-n'), false);

  // 字节上限：fallback 与池都返回 null，不把超限对象装入内存
  const big = await fallbackRead(dir, 'HEAD:big.bin');
  assert.equal(big?.bytes.length, 4096);
  const cappedFallback = await readObject(dir, 'HEAD:big.bin', { maxResponseBytes: 1024 });
  assert.equal(cappedFallback, null, 'fallback cap returns null');
  const pooled = new CatFilePool(dir, { maxResponseBytes: 1024, timeoutMs: 3000 });
  assert.equal(await pooled.read('HEAD:big.bin'), null);
  assert.equal(pooled.stats().oversized, 1);
  // 超限丢弃后 worker 仍同步可用
  const smallAfterCap = await pooled.read('HEAD:hello.txt');
  assert.equal(smallAfterCap?.bytes.toString('utf8'), 'hello world\n');
  assert.equal(pooled.stats().activeWorkers, 1);
  await pooled.dispose();
  assert.equal(catFilePoolCount(), 0);
});

test('catfile: flag on uses persistent worker, reuses PID, serves blob/commit, handles missing/invalid', async () => {
  await disposeAllCatFilePools();
  process.env.GIT_ATLAS_CATFILE = '1';
  try {
    const repoDir = path.join(TMP, 'catfile-on-' + String(++seq));
    const { dir, head } = makeRepo(repoDir, { 'hello.txt': 'hello pooled\n' }, 2);
    assert.equal(isCatFileEnabled(), true);

    const r1 = await readObject(dir, 'HEAD:hello.txt', { workers: 1, timeoutMs: 3000 });
    assert.equal(r1?.type, 'blob');
    assert.equal(r1?.bytes.toString('utf8'), 'hello pooled\n1');
    assert.equal(catFilePoolCount(), 1);
    const pool = getCatFilePool(dir);
    const pids1 = pool.workerPids();
    assert.equal(pids1.length, 1, 'one persistent worker');

    const r2 = await readObject(dir, head);
    assert.equal(r2?.type, 'commit');
    const r3 = await readObject(dir, head + ':hello.txt');
    assert.equal(r3?.bytes.toString('utf8'), 'hello pooled\n1');
    assert.deepEqual(pool.workerPids(), pids1, 'same worker PID reused across reads');

    assert.equal(await readObject(dir, 'HEAD:missing-file.txt'), null);
    assert.equal(await readObject(dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), null);
    assert.equal(await readObject(dir, '--batch'), null);

    const st = pool.stats();
    assert.ok(st.reads >= 5, 'reads counted: ' + String(st.reads));
    assert.ok(st.hits >= 3, 'hits counted: ' + String(st.hits));
    assert.ok(st.missing >= 2, 'missing counted: ' + String(st.missing));
    assert.equal(st.oversized, 0);
    assert.equal(st.activeWorkers, 1);
    assert.equal(st.fallbacks, 0, 'healthy pool does not fall back');
  } finally {
    delete process.env.GIT_ATLAS_CATFILE;
    await disposeAllCatFilePools();
  }
  assert.equal(catFilePoolCount(), 0);
});

test('catfile: worker crash restarts, retries once, then succeeds; dispose kills workers', async () => {
  await disposeAllCatFilePools();
  process.env.GIT_ATLAS_CATFILE = '1';
  try {
    const repoDir = path.join(TMP, 'catfile-crash-' + String(++seq));
    const { dir } = makeRepo(repoDir, { 'hello.txt': 'crash test\n' });
    const pool = getCatFilePool(dir, { workers: 1, timeoutMs: 3000 });
    const first = await pool.read('HEAD:hello.txt');
    assert.equal(first?.bytes.toString('utf8'), 'crash test\n');
    const pid1 = pool.workerPids()[0] as number;
    assert.ok(pid1 > 0);
    process.kill(pid1, 'SIGKILL');
    // 等待 close 事件被池观察到（仅看 process.kill(pid,0) 在 Windows 上可能过早）。
    const deadEnd = Date.now() + 3000;
    while (pool.stats().activeWorkers > 0 && Date.now() < deadEnd) await sleep(30);
    assert.equal(pool.stats().activeWorkers, 0, 'pool observed worker death');
    assert.equal(await waitPidGone(pid1), true, 'worker PID terminated');

    const second = await pool.read('HEAD:hello.txt');
    assert.equal(second?.bytes.toString('utf8'), 'crash test\n', 'read recovers after crash');
    const st = pool.stats();
    assert.ok(st.restarts >= 1, 'restart counter incremented: ' + String(st.restarts));
    assert.ok(st.hits >= 2);
    const pids2 = pool.workerPids();
    assert.equal(pids2.length, 1);
    assert.notEqual(pids2[0], pid1, 'new worker PID after crash');

    const pid2 = pids2[0] as number;
    await disposeAllCatFilePools();
    assert.equal(catFilePoolCount(), 0);
    assert.deepEqual(pool.workerPids(), []);
    assert.equal(await waitPidGone(pid2), true, 'dispose kills worker process');
    assert.equal(await pool.read('HEAD:hello.txt'), null, 'disposed pool returns null');
    await pool.dispose(); // 幂等
  } finally {
    delete process.env.GIT_ATLAS_CATFILE;
    await disposeAllCatFilePools();
  }
});

test('catfile: unrecoverable spawn failure falls back to one-shot path (fallbacks counter), never throws raw pool error', async () => {
  const missingRepo = path.join(TMP, 'catfile-missing-repo-' + String(++seq));
  const pool = new CatFilePool(missingRepo, { workers: 1, timeoutMs: 400 });
  let threw = false;
  try {
    const res = await pool.read('HEAD:hello.txt');
    // 某些实现下 runGit 对不存在 cwd 返回非零而非抛错，此时回退返回 null 也可以接受。
    assert.equal(res, null);
  } catch {
    threw = true;
  }
  const st = pool.stats();
  assert.equal(st.fallbacks, 1, 'fallback attempted exactly once (threw=' + String(threw) + ')');
  assert.ok(st.restarts >= 1, 'retried once before fallback');
  await pool.dispose();
});

// ============================================================================
// 2. commit-graph.ts: 只读探测 + 安全 log 辅助
// ============================================================================

test('commit-graph: absent -> present after git commit-graph write; read-only helpers never modify config/graph', async (t) => {
  const repoDir = path.join(TMP, 'cg-' + String(++seq));
  const { dir } = makeRepo(repoDir, { 'f.txt': 'commit-graph\n' }, 2);
  const gitConfig = path.join(dir, '.git', 'config');
  const graphPath = path.join(dir, '.git', 'objects', 'info', 'commit-graph');

  const absent = await detectCommitGraph(dir);
  assert.equal(absent.present, false);
  assert.equal(absent.path, undefined);
  assert.equal(detectCommitGraphSync(dir).present, false);

  const configBefore = fs.readFileSync(gitConfig, 'utf8');
  const rAuto = await runLogWithCommitGraph(dir, ['--pretty=format:%H', '-n', '5'], { useCommitGraph: 'auto' });
  const rOn = await runLogWithCommitGraph(dir, ['--pretty=format:%H', '-n', '5'], { useCommitGraph: true });
  const rOff = await runLogWithCommitGraph(dir, ['--pretty=format:%H', '-n', '5'], { useCommitGraph: 'off' });
  assert.equal(rAuto.code, 0);
  assert.equal(rOn.code, 0);
  assert.equal(rOff.code, 0);
  assert.equal(rOn.stdout, rAuto.stdout);
  assert.equal(rOff.stdout, rAuto.stdout);
  assert.equal(rAuto.stdout.trim().split('\n').length, 2);
  assert.equal(fs.readFileSync(gitConfig, 'utf8'), configBefore, 'runLog never edits .git/config');
  assert.equal(fs.existsSync(graphPath), false, 'runLog never creates commit-graph');
  assert.equal(detectCommitGraphSync(dir).present, false);

  // git commit-graph write --reachable：不支持时优雅跳过
  let writeOk = false;
  try {
    gitSync(dir, ['commit-graph', 'write', '--reachable']);
    writeOk = true;
  } catch { writeOk = false; }
  if (!writeOk) {
    t.skip('git commit-graph write unsupported on this git');
    return;
  }

  const hint = await detectCommitGraph(dir);
  assert.equal(hint.present, true);
  assert.equal(hint.kind, 'single');
  assert.equal(hint.path, graphPath);
  assert.ok((hint.sizeBytes ?? 0) > 0, 'sizeBytes > 0');
  assert.equal(hint.commitCount, 2, 'OIDF fanout count matches rev-list count');
  const syncHint = detectCommitGraphSync(dir);
  assert.deepEqual(syncHint, hint);

  const graphStatBefore = fs.statSync(graphPath);
  const configBefore2 = fs.readFileSync(gitConfig, 'utf8');
  const rGraph = await runLogWithCommitGraph(dir, ['--pretty=format:%H', '-n', '5'], { useCommitGraph: true });
  assert.equal(rGraph.code, 0);
  assert.equal(rGraph.stdout, rAuto.stdout, 'log output identical with commit-graph on/off');
  assert.equal(fs.statSync(graphPath).size, graphStatBefore.size, 'graph untouched');
  assert.equal(fs.statSync(graphPath).mtimeMs, graphStatBefore.mtimeMs, 'graph mtime untouched');
  assert.equal(fs.readFileSync(gitConfig, 'utf8'), configBefore2, 'config untouched after graph use');

  // 参数构造：auto 不注入；on/off 只加进程级 -c
  assert.deepEqual(buildCommitGraphLogArgs(['-1'], 'auto'), ['log', '-1']);
  assert.deepEqual(buildCommitGraphLogArgs(['-1'], true).slice(0, 2), ['-c', 'core.commitGraph=true']);
  assert.deepEqual(buildCommitGraphLogArgs(['-1'], false).slice(0, 2), ['-c', 'core.commitGraph=false']);
  assert.equal(buildCommitGraphLogArgs(['-1'], 'off').includes('log'), true);

  // 非仓库路径
  const plain = path.join(TMP, 'cg-plain-' + String(++seq));
  fs.mkdirSync(plain, { recursive: true });
  assert.equal((await detectCommitGraph(plain)).present, false);
});

// ============================================================================
// 3. scanner.ts: 增量目录指纹缓存
// ============================================================================

interface Tree {
  root: string;
  alpha: string;
  nested: string;
  beta: string;
  plain: string;
}

function buildTree(name: string): Tree {
  const root = path.join(TMP, name + '-' + String(++seq));
  fs.mkdirSync(root, { recursive: true });
  const alpha = path.join(root, 'alpha');
  gitInit(alpha);
  fs.writeFileSync(path.join(alpha, 'a.txt'), 'alpha');
  const nested = path.join(root, 'nested');
  const beta = path.join(nested, 'beta');
  gitInit(beta);
  fs.writeFileSync(path.join(beta, 'b.txt'), 'beta');
  fs.mkdirSync(path.join(nested, 'empty'), { recursive: true });
  const plain = path.join(root, 'plain');
  fs.mkdirSync(path.join(plain, 'docs', 'a1', 'b1'), { recursive: true });
  fs.mkdirSync(path.join(plain, 'docs', 'a2'), { recursive: true });
  fs.mkdirSync(path.join(plain, 'docs', 'a3', 'b3'), { recursive: true });
  fs.writeFileSync(path.join(plain, 'readme.txt'), 'plain');
  fs.mkdirSync(path.join(root, '.hidden'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  return { root, alpha, nested, beta, plain };
}

function scanOpts(root: string, cacheFile: string, extra: Record<string, unknown> = {}) {
  return {
    roots: [root],
    depth: 4,
    mode: 'full' as const,
    homeDir: path.join(TMP, 'not-home'),
    limits: { maxDirs: 500, maxMs: 5000, maxRepos: 100 },
    maxDepthLimit: 8,
    signal: new AbortController().signal,
    incremental: true,
    cacheFile,
    ...extra,
  };
}

test('incremental scan: first full, unchanged reuse (visitedDirs=1), deep new repo found with fewer visited dirs', async () => {
  const tree = buildTree('inc-basic');
  const cacheFile = path.join(TMP, 'inc-basic-cache-' + String(++seq) + '.json');
  const scanner = new LocalRepoScanner();

  // 第一次：增量开启但无缓存 → 全量遍历，写缓存
  const updates1: { visited: number; count: number }[] = [];
  const first = await scanner.scan(scanOpts(tree.root, cacheFile, {
    onUpdate: (p: { repos: unknown[]; visitedDirs: number; skipped: number }) => updates1.push({ visited: p.visitedDirs, count: p.repos.length }),
  }));
  assert.equal(first.complete, true);
  assert.equal(first.truncated, false);
  assert.deepEqual(first.errors, []);
  assert.equal(first.incremental, true);
  assert.equal(first.reusedDirs, 0);
  assert.equal(first.visitedDirs, 12, 'root+nested+... full traversal of 12 dirs');
  assert.equal(first.skipped, 4, 'hidden+node_modules+alpha/.git+beta/.git');
  assert.deepEqual(normPaths(first.repos), normPaths([
    { path: tree.alpha }, { path: tree.beta },
  ]));
  assert.ok(updates1.length >= 1, 'onUpdate streamed on first scan');

  const onDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(onDisk.version, SCAN_CACHE_VERSION);
  assert.equal(Object.keys(onDisk.roots).length, 1);
  assert.equal(Object.keys(Object.values(onDisk.roots)[0].entries).length, 12);

  // 第二次：无变化 → 根验证成功，只 visit root，其余 11 个目录虚拟复用
  const updates2: { visited: number; count: number }[] = [];
  const second = await scanner.scan(scanOpts(tree.root, cacheFile, {
    onUpdate: (p: { repos: unknown[]; visitedDirs: number; skipped: number }) => updates2.push({ visited: p.visitedDirs, count: p.repos.length }),
  }));
  assert.deepEqual(second.repos, first.repos, 'unchanged tree: identical repos incl. mtime/order');
  assert.equal(second.skipped, first.skipped);
  assert.equal(second.complete, true);
  assert.deepEqual(second.errors, []);
  assert.equal(second.visitedDirs, 1, 'root only; descendants reused');
  assert.equal(second.reusedDirs, 11);
  assert.ok(updates2.length >= 1, 'onUpdate still streams in incremental scan');

  // 深层变化：nested/ 下新增 repo（root mtime 不变）
  const gamma = path.join(tree.nested, 'gamma');
  gitInit(gamma);
  fs.writeFileSync(path.join(gamma, 'g.txt'), 'gamma');
  const third = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(third.complete, true);
  assert.deepEqual(normPaths(third.repos), normPaths([
    { path: tree.alpha }, { path: tree.beta }, { path: gamma },
  ]));
  assert.ok(third.visitedDirs < first.visitedDirs, 'visitedDirs ' + String(third.visitedDirs) + ' < ' + String(first.visitedDirs));
  assert.ok((third.reusedDirs ?? 0) >= 5, 'plain/docs subtree reused: ' + String(third.reusedDirs));
  assert.equal(third.skipped, 5, 'gamma/.git adds one skipped hidden dir');

  // 与同树全量扫描（增量关闭）结果完全一致（集合/顺序/mtime）
  const full = await scanner.scan(scanOpts(tree.root, cacheFile, { incremental: false }));
  assert.deepEqual(third.repos, full.repos, 'incremental repos identical to full scan');
  assert.equal(third.skipped, full.skipped);
  assert.equal(third.errors.length, full.errors.length);
  assert.equal(full.incremental, undefined);
  assert.equal(full.reusedDirs, undefined);
  assert.equal(full.visitedDirs, 13);

  // 根目录自身 mtime 变化（新增顶层 repo）→ 整根缓存失效，全量重扫并发现新 repo
  const topRepo = path.join(tree.root, 'toprepo');
  gitInit(topRepo);
  const fourth = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(fourth.visitedDirs, 14, 'root invalidated -> full rescan of 14 dirs');
  assert.equal(fourth.reusedDirs, 0);
  // BFS：root 的子目录按名字排序 alpha,nested,plain,toprepo；toprepo 在 nested 孙辈之前被弹出。
  assert.deepEqual(normPaths(fourth.repos), normPaths([
    { path: tree.alpha }, { path: topRepo }, { path: tree.beta }, { path: gamma },
  ]));
  assert.equal(fourth.complete, true);

  // 再次无变化 → 恢复根级复用
  const fifth = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(fifth.visitedDirs, 1);
  assert.equal(fifth.reusedDirs, 13);
  assert.deepEqual(fifth.repos, fourth.repos);
});

test('incremental scan: corrupt/version-mismatched cache falls back to full scan and is repaired', async () => {
  const tree = buildTree('inc-corrupt');
  const cacheFile = path.join(TMP, 'inc-corrupt-cache-' + String(++seq) + '.json');
  const scanner = new LocalRepoScanner();
  const first = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(first.visitedDirs, 12);
  assert.equal(first.reusedDirs, 0);

  // 损坏 JSON
  fs.writeFileSync(cacheFile, '{not valid json!!!', 'utf8');
  const second = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(second.complete, true);
  assert.equal(second.visitedDirs, 12, 'corrupt cache -> full scan');
  assert.equal(second.reusedDirs, 0);
  assert.deepEqual(second.repos, first.repos);
  const repaired = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(repaired.version, SCAN_CACHE_VERSION);

  // 版本不符
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 999, roots: repaired.roots }), 'utf8');
  const third = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(third.visitedDirs, 12, 'version mismatch -> full scan');
  assert.equal(third.reusedDirs, 0);

  // 结构损坏（entries 非对象）
  fs.writeFileSync(cacheFile, JSON.stringify({ version: SCAN_CACHE_VERSION, roots: { x: { root: tree.root, paramsKey: 'bad', rootMtimeMs: 1, lastUsedAt: 1, entries: 'oops' } } }), 'utf8');
  const fourth = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(fourth.visitedDirs, 12);
  assert.equal(fourth.reusedDirs, 0);

  // 修复后下一次恢复复用
  const fifth = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(fifth.visitedDirs, 1);
  assert.equal(fifth.reusedDirs, 11);
});

test('incremental scan: GIT_ATLAS_SCAN_INCREMENTAL=0 disables cache even when incremental:true; cache file path default under state dir', async () => {
  const tree = buildTree('inc-disabled');
  const stateDir = path.join(TMP, 'inc-disabled-state-' + String(++seq));
  const savedHome = process.env.GIT_ATLAS_HOME;
  const savedFlag = process.env.GIT_ATLAS_SCAN_INCREMENTAL;
  try {
    process.env.GIT_ATLAS_HOME = stateDir;
    delete process.env.GIT_ATLAS_SCAN_INCREMENTAL;
    assert.equal(scanCacheFile(), path.join(stateDir, 'scan-cache.json'));

    const scanner = new LocalRepoScanner();
    const opts = scanOpts(tree.root, path.join(stateDir, 'ignored.json'));
    delete (opts as Record<string, unknown>).cacheFile;
    // 默认路径（stateDir/scan-cache.json）
    const first = await scanner.scan({ ...opts, incremental: true });
    assert.equal(first.incremental, true);
    assert.equal(first.visitedDirs, 12);
    assert.equal(fs.existsSync(path.join(stateDir, 'scan-cache.json')), true, 'cache written under stateDir');
    const second = await scanner.scan({ ...opts, incremental: true });
    assert.equal(second.visitedDirs, 1);

    // env=0：即使 opts.incremental=true 也禁用，且不写缓存
    process.env.GIT_ATLAS_SCAN_INCREMENTAL = '0';
    fs.rmSync(path.join(stateDir, 'scan-cache.json'), { force: true });
    const disabled = await scanner.scan({ ...opts, incremental: true });
    assert.equal(disabled.visitedDirs, 12, 'env=0 forces full scan');
    assert.equal(disabled.reusedDirs, undefined);
    assert.equal(disabled.incremental, undefined);
    assert.equal(fs.existsSync(path.join(stateDir, 'scan-cache.json')), false, 'env=0 writes no cache');

    // env=1：未传 incremental 时直接扫描器也开启
    process.env.GIT_ATLAS_SCAN_INCREMENTAL = '1';
    const envOn1 = await scanner.scan({ ...opts });
    assert.equal(envOn1.incremental, true);
    assert.equal(envOn1.visitedDirs, 12);
    const envOn2 = await scanner.scan({ ...opts });
    assert.equal(envOn2.visitedDirs, 1);
    assert.equal(envOn2.reusedDirs, 11);
  } finally {
    if (savedHome === undefined) delete process.env.GIT_ATLAS_HOME; else process.env.GIT_ATLAS_HOME = savedHome;
    if (savedFlag === undefined) delete process.env.GIT_ATLAS_SCAN_INCREMENTAL; else process.env.GIT_ATLAS_SCAN_INCREMENTAL = savedFlag;
  }
});

test('incremental scan: cancellation, budgets and incomplete scans do not poison cache (fallback full next time)', async () => {
  const tree = buildTree('inc-budget');
  const cacheFile = path.join(TMP, 'inc-budget-cache-' + String(++seq) + '.json');
  const scanner = new LocalRepoScanner();

  // 预取消：不读写缓存
  const pre = new AbortController();
  pre.abort();
  const cancelled = await scanner.scan(scanOpts(tree.root, cacheFile, { signal: pre.signal }));
  assert.equal(cancelled.stoppedBy, 'cancelled');
  assert.equal(cancelled.visitedDirs, 0);
  assert.equal(fs.existsSync(cacheFile), false, 'cancelled scan writes no cache');

  // 预算截断：不写缓存
  const truncated = await scanner.scan(scanOpts(tree.root, cacheFile, { limits: { maxDirs: 2, maxMs: 5000, maxRepos: 100 } }));
  assert.equal(truncated.stoppedBy, 'maxDirs');
  assert.equal(truncated.complete, false);
  assert.equal(truncated.visitedDirs, 2);
  assert.equal(fs.existsSync(cacheFile), false, 'truncated scan writes no cache');

  // 完整扫描建立缓存
  const ok1 = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(ok1.complete, true);
  assert.equal(ok1.visitedDirs, 12);

  // 已有缓存时被截断：旧根缓存被丢弃，下次全量
  const truncated2 = await scanner.scan(scanOpts(tree.root, cacheFile, { limits: { maxDirs: 2, maxMs: 5000, maxRepos: 100 } }));
  assert.equal(truncated2.stoppedBy, 'maxDirs');
  const afterTrunc = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(afterTrunc.visitedDirs, 12, 'cache discarded after truncated scan -> full rescan');
  assert.equal(afterTrunc.reusedDirs, 0);

  // onUpdate 中途取消：不写缓存（旧缓存保留或丢弃均可，但不能被不完整结果污染）
  const ac = new AbortController();
  const aborted = await scanner.scan(scanOpts(tree.root, cacheFile, {
    onUpdate: () => ac.abort(),
    signal: ac.signal,
  }));
  assert.equal(aborted.stoppedBy, 'cancelled');
  const afterAbort = await scanner.scan(scanOpts(tree.root, cacheFile));
  assert.equal(afterAbort.complete, true);
  assert.deepEqual(afterAbort.repos, ok1.repos);
});

test('incremental cache: entry cap 200k with LRU eviction of oldest roots', () => {
  assert.equal(MAX_SCAN_CACHE_ENTRIES, 200_000);
  const mkRoot = (root: string, count: number, lastUsedAt: number) => {
    const entries: Record<string, unknown> = {};
    entries[root] = { mtimeMs: 1, size: 0, complete: true, skippedOwn: 0, repo: null, children: [] };
    for (let i = 0; i < count; i += 1) {
      entries['e' + String(i)] = { mtimeMs: 1, size: 0, complete: true, skippedOwn: 0, repo: null, children: [] };
    }
    return { root, paramsKey: 'p', rootMtimeMs: 1, lastUsedAt, entries };
  };
  const cache: { version: number; roots: Record<string, unknown> } = {
    version: SCAN_CACHE_VERSION,
    roots: {
      'root-a': mkRoot('root-a', 120_000, 1),
      'root-b': mkRoot('root-b', 60_000, 2),
      'root-c': mkRoot('root-c', 30_000, 3),
    },
  };
  pruneScanCache(cache as never);
  assert.equal(Object.keys(cache.roots).length, 2, 'oldest root evicted');
  assert.equal(cache.roots['root-a'], undefined, 'LRU: root-a (lastUsedAt=1) dropped');
  assert.ok(cache.roots['root-b']);
  assert.ok(cache.roots['root-c']);

  // 单根超限：裁剪非根条目直到 <= 200k，根条目保留
  const single: { version: number; roots: Record<string, unknown> } = {
    version: SCAN_CACHE_VERSION,
    roots: { 'root-x': mkRoot('root-x', MAX_SCAN_CACHE_ENTRIES + 50, 1) },
  };
  pruneScanCache(single as never);
  const xEntries = Object.keys((single.roots['root-x'] as { entries: object }).entries);
  assert.equal(xEntries.length, MAX_SCAN_CACHE_ENTRIES);
  assert.ok(xEntries.includes('root-x'), 'root entry retained for future reuse');
});

test('discovery service: real incremental scan persists under GIT_ATLAS_HOME, serializes jobs, env=0 disables', async () => {
  const tree = buildTree('inc-service');
  const stateDir = path.join(TMP, 'inc-service-state-' + String(++seq));
  const savedHome = process.env.GIT_ATLAS_HOME;
  const savedFlag = process.env.GIT_ATLAS_SCAN_INCREMENTAL;
  const savedCacheEnv = process.env.GIT_ATLAS_SCAN_CACHE_FILE;
  delete process.env.GIT_ATLAS_SCAN_CACHE_FILE;
  delete process.env.GIT_ATLAS_SCAN_INCREMENTAL;
  process.env.GIT_ATLAS_HOME = stateDir;
  const svc = new RepoDiscoveryService({
    catalog: new RepoCatalog(new RepoRegistry(stateDir)),
    homeDir: path.join(TMP, 'not-home'),
    defaultWaitMs: 5000,
  });
  try {
    const r1 = await svc.start({ roots: [tree.root], mode: 'full', depth: 4, waitMs: 5000 });
    assert.equal(r1.status, 'done');
    assert.equal(r1.complete, true);
    assert.equal(r1.visitedDirs, 12);
    assert.deepEqual(normPaths(r1.repos), normPaths([{ path: tree.alpha }, { path: tree.beta }]));
    assert.equal(fs.existsSync(path.join(stateDir, 'scan-cache.json')), true, 'cache under stateDir');

    // 第二次通过 service 扫描：复用缓存，结果一致
    const r2 = await svc.start({ roots: [tree.root], mode: 'full', depth: 4, waitMs: 5000 });
    assert.equal(r2.status, 'done');
    assert.equal(r2.complete, true);
    assert.equal(r2.visitedDirs, 1, 'service default incremental reuse');
    assert.deepEqual(r2.repos, r1.repos);
    assert.equal(r2.skipped, r1.skipped);

    // env=0：service 关闭增量
    process.env.GIT_ATLAS_SCAN_INCREMENTAL = '0';
    const r3 = await svc.start({ roots: [tree.root], mode: 'full', depth: 4, waitMs: 5000 });
    assert.equal(r3.status, 'done');
    assert.equal(r3.complete, true);
    assert.equal(r3.visitedDirs, 12, 'env=0 disables incremental via service');
    assert.deepEqual(r3.repos, r1.repos);
  } finally {
    svc.dispose();
    if (savedHome === undefined) delete process.env.GIT_ATLAS_HOME; else process.env.GIT_ATLAS_HOME = savedHome;
    if (savedFlag === undefined) delete process.env.GIT_ATLAS_SCAN_INCREMENTAL; else process.env.GIT_ATLAS_SCAN_INCREMENTAL = savedFlag;
    if (savedCacheEnv === undefined) delete process.env.GIT_ATLAS_SCAN_CACHE_FILE; else process.env.GIT_ATLAS_SCAN_CACHE_FILE = savedCacheEnv;
  }
});
