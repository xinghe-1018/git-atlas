import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LocalRepoScanner,
  validateScanRoot,
  probeRepoDir,
  IGNORED_DIR_NAMES,
  SCAN_LIMITS,
  SCAN_LIMITS_BY_MODE,
  SCAN_DEPTH,
  MAX_SCAN_DEPTH,
  MAX_SCAN_ROOTS,
  MAX_SCAN_ERRORS,
  type RawScanResult,
  type ScanRunOptions,
} from '../server/git/scanner.ts';
import { HttpError } from '../server/errors.ts';

// 临时夹具落 E:/git-atlas-data/tmp（不碰真实仓库与 ~/.git-atlas）；不可用时退回 OS tmp。
const PREFERRED_TMP = path.resolve('E:/git-atlas-data/tmp');
const TMP_BASE = (() => {
  try { if (fs.statSync(PREFERRED_TMP).isDirectory()) return PREFERRED_TMP; } catch { /* fall through */ }
  return os.tmpdir();
})();

const tempDirs: string[] = [];
const tempLinks: string[] = [];

after(() => {
  for (const link of tempLinks) {
    try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch { /* ignore */ } }
  }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `git-atlas-scanner-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function linkDir(target: string, link: string): void {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  tempLinks.push(link);
}

function makeWorktree(dir: string, opts: { head?: string; objects?: boolean; refs?: boolean; index?: boolean } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const g = path.join(dir, '.git');
  fs.mkdirSync(g, { recursive: true });
  fs.writeFileSync(path.join(g, 'HEAD'), opts.head ?? 'ref: refs/heads/main\n', 'utf8');
  if (opts.objects !== false) fs.mkdirSync(path.join(g, 'objects'), { recursive: true });
  if (opts.refs !== false) fs.mkdirSync(path.join(g, 'refs'), { recursive: true });
  if (opts.index) fs.writeFileSync(path.join(g, 'index'), '', 'utf8');
  return dir;
}

function makeBare(dir: string, opts: { config?: boolean; head?: string } = {}): string {
  fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'HEAD'), opts.head ?? 'ref: refs/heads/main\n', 'utf8');
  if (opts.config) fs.writeFileSync(path.join(dir, 'config'), '[core]\n\tbare = true\n', 'utf8');
  return dir;
}

function makeGitfileWorktree(dir: string, gitDir: string, commonDir: string, opts: { relative?: boolean } = {}): void {
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(commonDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/wt\n', 'utf8');
  fs.writeFileSync(path.join(gitDir, 'commondir'), `${path.relative(gitDir, commonDir) || '.'}\n`, 'utf8');
  fs.mkdirSync(path.join(commonDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(commonDir, 'refs'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const target = opts.relative === false ? gitDir : path.relative(dir, gitDir);
  fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${target}\n`, 'utf8');
}

function writeText(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

function quickScan(roots: string[], extra: Partial<ScanRunOptions> = {}): Promise<RawScanResult> {
  return new LocalRepoScanner().scan({
    roots,
    mode: 'quick',
    depth: SCAN_DEPTH.quick,
    signal: new AbortController().signal,
    ...extra,
  });
}

function fullScan(roots: string[], extra: Partial<ScanRunOptions> = {}): Promise<RawScanResult> {
  return new LocalRepoScanner().scan({
    roots,
    mode: 'full',
    depth: SCAN_DEPTH.full,
    signal: new AbortController().signal,
    ...extra,
  });
}

function paths(repos: { path: string }[]): string[] {
  return repos.map((r) => r.path);
}

function norm(p: string): string { return path.resolve(p); }

function assertRootError(raw: unknown, code: 'BAD_ROOT' | 'ROOT_NOT_ALLOWED'): void {
  assert.throws(
    () => validateScanRoot(raw),
    (err: unknown) => {
      assert.ok(err instanceof HttpError, `expected HttpError, got ${String(err)}`);
      assert.equal(err.status, 400);
      assert.equal(err.code, code);
      assert.ok(typeof err.message === 'string' && err.message.length > 0);
      return true;
    },
  );
}

test('constants and ignore list match contract', () => {
  assert.deepEqual(SCAN_LIMITS, { maxDirs: 8000, maxMs: 4000, maxRepos: 1000 });
  assert.deepEqual(SCAN_LIMITS_BY_MODE.quick, { maxDirs: 8000, maxMs: 4000, maxRepos: 1000 });
  assert.deepEqual(SCAN_LIMITS_BY_MODE.full, { maxDirs: 30000, maxMs: 15000, maxRepos: 2000 });
  assert.deepEqual(SCAN_DEPTH, { quick: 3, full: 5 });
  assert.equal(MAX_SCAN_DEPTH, 6);
  assert.equal(MAX_SCAN_ROOTS, 8);
  assert.equal(MAX_SCAN_ERRORS, 20);
  for (const name of ['.git', 'node_modules', '.venv', 'dist', 'build', 'AppData', 'Program Files (x86)', 'obj']) {
    assert.ok(IGNORED_DIR_NAMES.has(name), `missing ignored name ${name}`);
  }
  assert.equal(IGNORED_DIR_NAMES.has('foo.git'), false, 'bare dirs named *.git must not be ignored');
});

test('quick depth 3 vs full depth 5; depth 0 probes only roots', async () => {
  const base = mkTemp('depth');
  const repo3 = makeWorktree(path.join(base, 'a', 'b', 'repo'));
  const repo4 = makeWorktree(path.join(base, 'a', 'b', 'c', 'repo'));
  const quick = await quickScan([base]);
  assert.deepEqual(paths(quick.repos), [norm(repo3)]);
  assert.equal(quick.complete, true);
  assert.equal(quick.truncated, false);
  assert.equal(quick.stoppedBy, undefined);
  const full = await fullScan([base]);
  assert.deepEqual(paths(full.repos), [norm(repo3), norm(repo4)]);
  assert.equal(full.complete, true);
  assert.equal(full.truncated, false);
  // 默认 depth（不传）分别按 quick=3 / full=5 生效
  const quickDefault = await new LocalRepoScanner().scan({ roots: [base], mode: 'quick', signal: new AbortController().signal });
  assert.deepEqual(paths(quickDefault.repos), [norm(repo3)]);
  const fullDefault = await new LocalRepoScanner().scan({ roots: [base], mode: 'full', signal: new AbortController().signal });
  assert.deepEqual(paths(fullDefault.repos), [norm(repo3), norm(repo4)]);
  // depth 0 只看 roots 自身
  const d0 = await quickScan([repo3], { depth: 0 });
  assert.deepEqual(paths(d0.repos), [norm(repo3)]);
  assert.equal(d0.visitedDirs, 1);
});

test('quick stops at repo; full descends nested; root===home exception in quick', async () => {
  const base = mkTemp('stop');
  const repo = makeWorktree(path.join(base, 'repo'));
  const nested = makeWorktree(path.join(base, 'repo', 'nested'));
  const quick = await quickScan([base], { homeDir: os.homedir() });
  assert.deepEqual(paths(quick.repos), [norm(repo)]);
  const full = await fullScan([base]);
  assert.deepEqual(paths(full.repos), [norm(repo), norm(nested)]);

  const home = mkTemp('home');
  makeWorktree(home);
  const project = makeWorktree(path.join(home, 'Projects', 'p'));
  const homeScan = await quickScan([home], { homeDir: home });
  assert.deepEqual(paths(homeScan.repos), [norm(home), norm(project)]);
  const notHomeScan = await quickScan([home], { homeDir: base });
  assert.deepEqual(paths(notHomeScan.repos), [norm(home)]);
});

test('skips hidden/ignored symlinks; bare foo.git detected without descending', async () => {
  const base = mkTemp('ignore');
  const visible = makeWorktree(path.join(base, 'visible', 'repo'));
  makeWorktree(path.join(base, '.hidden', 'repo'));
  makeWorktree(path.join(base, 'node_modules', 'repo'));
  const bare = makeBare(path.join(base, 'foo.git'));
  makeWorktree(path.join(bare, 'nested'));
  // 指向 base 的 junction/symlink 成环：不得跟随
  linkDir(base, path.join(base, 'loop-link'));
  const res = await quickScan([base]);
  assert.deepEqual(paths(res.repos), [norm(bare), norm(visible)]);
  const byPath = new Map(res.repos.map((r) => [r.path, r]));
  assert.equal(byPath.get(norm(bare))?.kind, 'bare');
  assert.equal(byPath.get(norm(visible))?.kind, 'worktree');
  assert.equal(res.repos.some((r) => r.path.includes('nested')), false);
  // base: .hidden + loop-link + node_modules => 3（quick 在 repo 处停止，不再读 repo/.git）
  assert.equal(res.skipped, 3);
  // full 模式 bare 仍不下降
  const full = await fullScan([base]);
  assert.equal(full.repos.some((r) => r.path.includes('nested')), false);
  assert.deepEqual(paths(full.repos), [norm(bare), norm(visible)]);
  // full 继续进入 repo 内部，读到隐藏 .git => 多 1
  assert.equal(full.skipped, 4);
  // .git 自身永不产出
  const dotGit = await quickScan([visible], { depth: 1 });
  assert.deepEqual(paths(dotGit.repos), [norm(visible)]);
});

test('worktree validation rejects malformed .git / links; accepts HEAD forms; bare markers', async () => {
  const base = mkTemp('valid');
  const goodRef = makeWorktree(path.join(base, 'good-ref'));
  const goodSha = makeWorktree(path.join(base, 'good-sha'), { head: 'a'.repeat(40) + '\n' });
  const goodSha64 = makeWorktree(path.join(base, 'good-sha64'), { head: 'b'.repeat(64) + '\n' });
  makeWorktree(path.join(base, 'bad-head'), { head: 'garbage\n' });
  makeWorktree(path.join(base, 'bad-empty-head'), { head: '' });
  makeWorktree(path.join(base, 'bad-objects'), { objects: false });
  makeWorktree(path.join(base, 'bad-refs'), { refs: false });
  fs.mkdirSync(path.join(base, 'bad-empty-git', '.git'), { recursive: true });
  writeText(path.join(base, 'bad-gitfile', '.git'), 'not a gitdir\n');
  writeText(path.join(base, 'bad-gitfile-missing', '.git'), `gitdir: ${path.join(base, 'no-such-gitdir')}\n`);
  // 指向别处 gitdir 的 .git 符号链接/junction 不允许
  const outside = mkTemp('outside');
  const realRepo = makeWorktree(outside, { objects: false, refs: false });
  const linkRepo = path.join(base, 'bad-dotgit-link');
  fs.mkdirSync(linkRepo, { recursive: true });
  linkDir(path.join(realRepo, '.git'), path.join(linkRepo, '.git'));
  // 不完整 bare 标记不产出
  writeText(path.join(base, 'not-bare-nohead', 'objects', '.keep'), '');
  writeText(path.join(base, 'not-bare-nohead', 'refs', '.keep'), '');
  fs.mkdirSync(path.join(base, 'not-bare-norefs', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(base, 'not-bare-norefs', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(base, 'not-bare-noobjects', 'refs'), { recursive: true });
  fs.writeFileSync(path.join(base, 'not-bare-noobjects', 'HEAD'), 'ref: refs/heads/main\n');
  const bareCfg = makeBare(path.join(base, 'bare-cfg.git'), { config: true });
  const bareNoCfg = makeBare(path.join(base, 'bare-nocfg.git'));
  const res = await quickScan([base]);
  const got = new Set(paths(res.repos));
  assert.deepEqual(
    [...got].sort(),
    [norm(goodRef), norm(goodSha), norm(goodSha64), norm(bareCfg), norm(bareNoCfg)].sort(),
  );
  assert.equal(res.complete, true);
});

test('gitfile worktree with gitdir + commondir (relative and absolute)', async () => {
  const base = mkTemp('gitfile');
  const wt = path.join(base, 'wt');
  const gitDir = path.join(base, 'gitdirs', 'wt');
  const common = path.join(base, 'common');
  makeGitfileWorktree(wt, gitDir, common, { relative: true });
  const wt2 = path.join(base, 'wt2');
  const gitDir2 = path.join(base, 'gitdirs', 'wt2');
  const common2 = path.join(base, 'common2');
  makeGitfileWorktree(wt2, gitDir2, common2, { relative: false });
  // 超大 gitfile 拒绝
  const huge = path.join(base, 'huge-gitfile');
  fs.mkdirSync(huge, { recursive: true });
  fs.writeFileSync(path.join(huge, '.git'), `gitdir: ${wt}\n${'x'.repeat(5000)}`);
  // NUL / 换行非法 gitfile 拒绝
  const nul = path.join(base, 'nul-gitfile');
  fs.mkdirSync(nul, { recursive: true });
  fs.writeFileSync(path.join(nul, '.git'), Buffer.from([0x67, 0x69, 0x74, 0x64, 0x69, 0x72, 0x3a, 0x20, 0x00, 0x0a]));

  const probe = await probeRepoDir(wt);
  assert.ok(probe);
  assert.equal(probe.kind, 'worktree');
  assert.equal(probe.gitDir, norm(gitDir));
  assert.equal(probe.commonDir, norm(common));

  const res = await quickScan([base]);
  assert.deepEqual(paths(res.repos), [norm(wt), norm(wt2)]);
  assert.equal(res.repos.every((r) => r.kind === 'worktree'), true);
  assert.equal(res.repos.some((r) => r.path === norm(huge) || r.path === norm(nul)), false);
});

test('mtimeMs: worktree max(dir, HEAD, index); bare dir mtime', async () => {
  const base = mkTemp('mtime');
  const repo = makeWorktree(path.join(base, 'repo'), { index: true });
  const t1 = 1_600_000_000;
  const t2 = 1_600_000_100;
  const t3 = 1_600_000_200;
  fs.utimesSync(path.join(repo, '.git', 'HEAD'), t1, t1);
  fs.utimesSync(path.join(repo, '.git', 'index'), t2, t2);
  fs.utimesSync(repo, t3, t3);
  const r1 = await quickScan([repo], { depth: 0 });
  assert.equal(r1.repos.length, 1);
  assert.ok(Math.abs(r1.repos[0]!.mtimeMs - t3 * 1000) < 2000, `mtime ${r1.repos[0]!.mtimeMs} vs ${t3 * 1000}`);
  const t4 = 1_600_000_400;
  fs.utimesSync(path.join(repo, '.git', 'index'), t4, t4);
  const r2 = await quickScan([repo], { depth: 0 });
  assert.ok(Math.abs(r2.repos[0]!.mtimeMs - t4 * 1000) < 2000);
  const t5 = 1_600_000_600;
  fs.utimesSync(path.join(repo, '.git', 'HEAD'), t5, t5);
  const r3 = await quickScan([repo], { depth: 0 });
  assert.ok(Math.abs(r3.repos[0]!.mtimeMs - t5 * 1000) < 2000);

  const bare = makeBare(path.join(base, 'bare.git'));
  const tb = 1_600_000_300;
  fs.utimesSync(bare, tb, tb);
  const rb = await quickScan([bare], { depth: 0 });
  assert.equal(rb.repos[0]?.kind, 'bare');
  assert.ok(Math.abs(rb.repos[0]!.mtimeMs - tb * 1000) < 2000);
});

test('budgets: maxDirs, maxRepos, maxMs stop with partial results', async () => {
  const root = mkTemp('b-dirs');
  fs.mkdirSync(path.join(root, 'a'), { recursive: true });
  makeWorktree(path.join(root, 'b', 'repo'));
  const d = await quickScan([root], { limits: { maxDirs: 1 } });
  assert.equal(d.stoppedBy, 'maxDirs');
  assert.equal(d.complete, false);
  assert.equal(d.truncated, true);
  assert.equal(d.visitedDirs, 1);
  assert.deepEqual(d.repos, []);

  const root2 = mkTemp('b-repos');
  const repoA = makeWorktree(path.join(root2, 'a-repo'));
  makeWorktree(path.join(root2, 'z-repo'));
  const rp = await quickScan([root2], { limits: { maxRepos: 1 } });
  assert.equal(rp.stoppedBy, 'maxRepos');
  assert.equal(rp.complete, false);
  assert.equal(rp.truncated, true);
  assert.equal(rp.repos.length, 1);
  assert.equal(rp.repos[0]!.path, norm(repoA));
  assert.equal(rp.visitedDirs, 2);

  const root3 = mkTemp('b-ms');
  fs.mkdirSync(path.join(root3, 'a'), { recursive: true });
  fs.mkdirSync(path.join(root3, 'b'), { recursive: true });
  let calls = 0;
  const now = (): number => 1000 + (++calls) * 100;
  const ms = await quickScan([root3], { limits: { maxMs: 150 }, now });
  assert.equal(ms.stoppedBy, 'maxMs');
  assert.equal(ms.complete, false);
  assert.equal(ms.truncated, true);
  assert.equal(ms.visitedDirs, 1);
  assert.deepEqual(ms.repos, []);

  const natural = await quickScan([root2]);
  assert.equal(natural.complete, true);
  assert.equal(natural.truncated, false);
  assert.equal(natural.stoppedBy, undefined);
  assert.equal(natural.repos.length, 2);
});

test('cancellation: pre-aborted signal and abort from onUpdate', async () => {
  const root = mkTemp('abort');
  makeWorktree(path.join(root, 'a', 'repo'));
  const pre = new AbortController();
  pre.abort();
  const res1 = await quickScan([root], { signal: pre.signal });
  assert.equal(res1.stoppedBy, 'cancelled');
  assert.equal(res1.complete, false);
  assert.equal(res1.truncated, true);
  assert.equal(res1.visitedDirs, 0);
  assert.deepEqual(res1.repos, []);

  const ac = new AbortController();
  const updates: number[] = [];
  const res2 = await quickScan([root], {
    signal: ac.signal,
    onUpdate: (p) => { updates.push(p.visitedDirs); ac.abort(); },
  });
  assert.deepEqual(updates, [1]);
  assert.equal(res2.stoppedBy, 'cancelled');
  assert.equal(res2.complete, false);
  assert.equal(res2.truncated, true);
  assert.equal(res2.visitedDirs, 1);
  assert.deepEqual(res2.repos, []);
});

test('errors: unreadable/missing roots recorded, scan continues, capped at 20', async () => {
  const base = mkTemp('errors');
  const repo = makeWorktree(path.join(base, 'repo'));
  const missing = path.join(base, 'missing-dir');
  const res = await quickScan([missing, base]);
  assert.equal(res.complete, true);
  assert.equal(res.truncated, false);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0]!.path, norm(missing));
  assert.equal(res.errors[0]!.message, 'ENOENT');
  assert.deepEqual(paths(res.repos), [norm(repo)]);

  const missingRoots = Array.from({ length: 25 }, (_, i) => path.join(base, `no-such-${i}`));
  const capped = await quickScan(missingRoots);
  assert.equal(capped.errors.length, 20);
  assert.equal(capped.visitedDirs, 25);
  assert.equal(capped.complete, true);
  assert.equal(capped.truncated, false);
  assert.ok(capped.errors.every((e) => e.message === 'ENOENT'));
});

test('multi-root: dedupe by normKey, actual visitedDirs, deterministic order', async () => {
  const baseA = mkTemp('multi-a');
  const arepo = makeWorktree(path.join(baseA, 'arepo'));
  const zrepo = makeWorktree(path.join(baseA, 'zrepo'));
  const baseB = mkTemp('multi-b');
  const brepo = makeWorktree(path.join(baseB, 'brepo'));
  const r1 = await quickScan([baseA, baseB]);
  assert.deepEqual(paths(r1.repos), [norm(arepo), norm(zrepo), norm(brepo)]);
  const r2 = await quickScan([baseA, baseB]);
  assert.deepEqual(paths(r2.repos), paths(r1.repos));

  const overlap = await quickScan([baseA, arepo]);
  assert.deepEqual(paths(overlap.repos), [norm(arepo), norm(zrepo)]);
  assert.equal(overlap.visitedDirs, 4);
  assert.equal(overlap.repos.filter((r) => r.path === norm(arepo)).length, 1);
});

test('zero git: scanner source has no child_process/exec/spawn references', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../server/git/scanner.ts', import.meta.url)), 'utf8');
  assert.equal(/child_process/.test(src), false, 'scanner must not import child_process');
  assert.equal(/\b(execSync|execFileSync|execFile|spawnSync|spawn)\s*\(/.test(src), false, 'scanner must not spawn processes');
  assert.equal(/\brunGit\b/.test(src), false, 'scanner must not call runGit');
});

test('validateScanRoot: valid root passes and returns normalized path', () => {
  let validRoot: string;
  try { validRoot = validateScanRoot(TMP_BASE); } catch { validRoot = os.homedir(); }
  assert.equal(validateScanRoot(validRoot), path.resolve(validRoot));
  const temp = mkTemp('root-valid');
  let normalized: string | null = null;
  try { normalized = validateScanRoot(temp); } catch { normalized = null; }
  if (normalized !== null) {
    assert.equal(normalized, path.resolve(temp));
    assert.equal(validateScanRoot(temp + path.sep), path.resolve(temp));
  }
});

test('validateScanRoot: BAD_ROOT for invalid input / missing / non-directory', () => {
  const temp = mkTemp('root-bad');
  const file = path.join(temp, 'file.txt');
  writeText(file, 'x');
  for (const bad of [123, null, undefined, {}, [], '', '   ', 'relative/path', path.join(temp, 'missing'), file, `${temp}\0x`]) {
    assertRootError(bad, 'BAD_ROOT');
  }
});

test('validateScanRoot: ROOT_NOT_ALLOWED for UNC/device/drive-root/system dirs and link escape', () => {
  const temp = mkTemp('root-denied');
  const fsRoot = path.parse(path.resolve(temp)).root;
  for (const bad of [
    '\\\\server\\share\\repo',
    '//server/share/repo',
    '\\\\?\\C:\\Windows',
    '\\\\.\\C:\\Windows',
    fsRoot,
  ]) {
    assertRootError(bad, 'ROOT_NOT_ALLOWED');
  }
  if (process.platform === 'win32') {
    if (fs.existsSync('C:\\Windows')) assertRootError('C:\\Windows', 'ROOT_NOT_ALLOWED');
    if (fs.existsSync('C:\\Windows\\System32')) assertRootError('C:\\Windows\\System32', 'ROOT_NOT_ALLOWED');
    if (fs.existsSync('C:\\ProgramData')) assertRootError('C:\\ProgramData', 'ROOT_NOT_ALLOWED');
    // 不要用 os.tmpdir()：测试 harness 可能把 TMPDIR 指到 E:/git-atlas-data/tmp（可扫描）；这里固定拒绝 AppData 段。
    const appData = path.join(os.homedir(), 'AppData', 'Local');
    if (fs.existsSync(appData)) assertRootError(appData, 'ROOT_NOT_ALLOWED');
  } else if (process.platform === 'darwin') {
    if (fs.existsSync('/System')) assertRootError('/System', 'ROOT_NOT_ALLOWED');
    if (fs.existsSync('/usr')) assertRootError('/usr', 'ROOT_NOT_ALLOWED');
  } else {
    if (fs.existsSync('/proc')) assertRootError('/proc', 'ROOT_NOT_ALLOWED');
    if (fs.existsSync('/usr')) assertRootError('/usr', 'ROOT_NOT_ALLOWED');
  }
  // 指向系统目录的根链接必须按真实路径拒绝
  const sysTarget = process.platform === 'win32' ? 'C:\\Windows' : process.platform === 'darwin' ? '/System' : '/proc';
  if (fs.existsSync(sysTarget)) {
    const link = path.join(temp, 'sys-link');
    linkDir(sysTarget, link);
    assertRootError(link, 'ROOT_NOT_ALLOWED');
  }
});
