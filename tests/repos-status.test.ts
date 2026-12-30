import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';

const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : os.tmpdir());
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-repos-status-'));
const GLOBAL_CFG = path.join(TMP, 'global.gitconfig');

process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CFG;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
process.env.GIT_AUTHOR_NAME = 'Atlas Test';
process.env.GIT_AUTHOR_EMAIL = 'atlas@example.com';
process.env.GIT_COMMITTER_NAME = 'Atlas Test';
process.env.GIT_COMMITTER_EMAIL = 'atlas@example.com';
fs.mkdirSync(process.env.GIT_ATLAS_HOME, { recursive: true });

const { registerCoreRoutes } = await import('../server/routes/core.ts');
const { registerRepoRoutes } = await import('../server/routes/repos.ts');

let seq = 0;
const servers: { close: (cb?: () => void) => void }[] = [];

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function gitRun(cwd: string, args: string[]) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    windowsHide: true,
  });
}

function gitSync(cwd: string, args: string[]): string {
  const r = gitRun(cwd, args);
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout;
}

function newRepo(name: string): string {
  const dir = path.join(TMP, name + '-' + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'user.name', 'Atlas Test']);
  gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  return dir;
}

function commitAll(repo: string, msg: string) {
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-qm', msg]);
}

function makeBare(name: string): string {
  const dir = path.join(TMP, name + '-' + (++seq) + '.git');
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '--bare', '-b', 'main']);
  return dir;
}

function cloneRepo(bare: string, name: string): string {
  const dir = path.join(TMP, name + '-' + (++seq));
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'clone', '-q', bare, dir], {
    cwd: TMP,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error('clone failed: ' + (r.stderr || r.stdout));
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'user.name', 'Atlas Test']);
  gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  return dir;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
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
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { base: 'http://127.0.0.1:' + port };
}

const { base } = await startServer();

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json();
  return { status: res.status, data };
}

function statuses(paths: unknown, fetch?: boolean) {
  const body: Record<string, unknown> = { paths };
  if (fetch !== undefined) body.fetch = fetch;
  return call('POST', '/api/repos/statuses', body);
}

test('repos/statuses: counts (staged/unstaged/untracked/dirty dedupe), order, duplicates, non-repo entries', async () => {
  const repo = newRepo('dirty');
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) fs.writeFileSync(path.join(repo, f), 'base\n');
  commitAll(repo, 'init');

  fs.writeFileSync(path.join(repo, 'a.txt'), 'modified unstaged\n'); // .M -> unstaged
  fs.writeFileSync(path.join(repo, 'b.txt'), 'staged\n');
  gitSync(repo, ['add', 'b.txt']); // M. -> staged
  fs.writeFileSync(path.join(repo, 'c.txt'), 'staged then modified\n');
  gitSync(repo, ['add', 'c.txt']);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'staged then modified again\n'); // MM -> staged + unstaged, 1 dirty path
  fs.unlinkSync(path.join(repo, 'd.txt')); // .D -> unstaged
  gitSync(repo, ['rm', '-q', 'e.txt']); // D. -> staged
  fs.writeFileSync(path.join(repo, 'untracked1.txt'), 'u1');
  fs.writeFileSync(path.join(repo, 'untracked2.txt'), 'u2');
  fs.writeFileSync(path.join(repo, '中文 文件.txt'), 'unicode space'); // untracked, unquoted path

  const clean = newRepo('clean');
  fs.writeFileSync(path.join(clean, 'only.txt'), 'ok\n');
  commitAll(clean, 'init');

  const plain = path.join(TMP, 'plain-not-a-repo.txt');
  fs.writeFileSync(plain, 'x');
  const nonRepoDir = path.join(TMP, 'not-a-repo-dir-' + (++seq));
  fs.mkdirSync(nonRepoDir, { recursive: true });
  const missing = path.join(TMP, 'missing-dir-' + (++seq));

  const started = Date.now();
  let r = await statuses([repo, clean, repo, nonRepoDir, missing, plain]);
  assert.equal(r.status, 200);
  assert.equal(typeof r.data.checkedAt, 'number');
  assert.ok(r.data.checkedAt >= started && r.data.checkedAt <= Date.now() + 1000);
  const list = r.data.statuses;
  assert.equal(list.length, 6);
  // 顺序与输入一一对应，重复保留
  assert.deepEqual(list.map((s: any) => s.path), [repo, clean, repo, nonRepoDir, missing, plain]);

  const dirty = list[0];
  assert.equal(dirty.ok, true);
  assert.equal(dirty.isRepo, true);
  assert.equal(dirty.path, repo);
  assert.equal(dirty.staged, 3, 'b(M.), c(MM), e(D.)');
  assert.equal(dirty.unstaged, 3, 'a(.M), c(MM), d(.D)');
  assert.equal(dirty.untracked, 3);
  assert.equal(dirty.conflicted, 0);
  // a,b,c,d,e + untracked1,untracked2,中文 文件 = 8 个不同路径（c 的 staged+unstaged 只算一次）
  assert.equal(dirty.dirty, 8);
  assert.equal(dirty.ahead, 0);
  assert.equal(dirty.behind, 0);
  assert.equal(dirty.branch, 'main');
  assert.equal(dirty.upstream, null);
  assert.equal(dirty.operation, null);
  assert.equal(dirty.fetched, undefined);
  assert.equal(dirty.fetchError, undefined);

  assert.deepEqual(list[2], list[0], 'duplicate path returns same entry');

  const cleanEntry = list[1];
  assert.equal(cleanEntry.ok, true);
  assert.equal(cleanEntry.isRepo, true);
  assert.equal(cleanEntry.dirty, 0);
  assert.equal(cleanEntry.staged, 0);
  assert.equal(cleanEntry.unstaged, 0);
  assert.equal(cleanEntry.untracked, 0);
  assert.equal(cleanEntry.conflicted, 0);
  assert.equal(cleanEntry.branch, 'main');

  for (const idx of [3, 4, 5]) {
    const bad = list[idx];
    assert.equal(bad.ok, false, 'index ' + idx);
    assert.equal(bad.isRepo, false, 'index ' + idx);
    assert.equal(typeof bad.error, 'string');
    assert.ok(bad.error.length > 0);
    assert.equal(bad.path, [repo, clean, repo, nonRepoDir, missing, plain][idx]);
    assert.equal(bad.dirty, 0);
    assert.equal(bad.staged, 0);
    assert.equal(bad.unstaged, 0);
    assert.equal(bad.untracked, 0);
    assert.equal(bad.conflicted, 0);
    assert.equal(bad.ahead, 0);
    assert.equal(bad.behind, 0);
    assert.equal(bad.branch, null);
    assert.equal(bad.upstream, null);
    assert.equal(bad.operation, null);
  }
  assert.ok(list[3].error.includes('不是 Git 仓库'), list[3].error);
  assert.ok(list[4].error.includes('不存在'), list[4].error);
  assert.ok(list[5].error.length > 0);

  // 空列表
  r = await statuses([]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.statuses, []);
  assert.equal(typeof r.data.checkedAt, 'number');

  // 参数校验
  const badRequests: unknown[] = [
    undefined,
    {},
    { paths: 'x' },
    { paths: [repo, 123] },
    { paths: Array.from({ length: 101 }, () => repo) },
    { paths: [], fetch: 'yes' },
    { paths: [], fetch: 1 },
    [],
  ];
  for (const b of badRequests) {
    r = b === undefined ? await call('POST', '/api/repos/statuses') : await call('POST', '/api/repos/statuses', b);
    assert.equal(r.status, 400, 'expected 400 for ' + JSON.stringify(b));
    assert.equal(typeof r.data.error, 'string');
  }
});

test('repos/statuses: ahead/behind, fetch=true updates behind, local commit ahead, detached HEAD', async () => {
  const bare = makeBare('remote');
  const main = newRepo('main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'c0\n');
  commitAll(main, 'c0');
  gitSync(main, ['remote', 'add', 'origin', bare]);
  gitSync(main, ['push', '-q', '-u', 'origin', 'main']);

  const other = cloneRepo(bare, 'other');

  // main 推 2 个新提交
  fs.writeFileSync(path.join(main, 'a.txt'), 'c1\n');
  commitAll(main, 'c1');
  fs.writeFileSync(path.join(main, 'b.txt'), 'c2\n');
  commitAll(main, 'c2');
  gitSync(main, ['push', '-q']);

  // other 未 fetch：本地 origin/main 还停在 c0
  let r = await statuses([other]);
  assert.equal(r.status, 200);
  let e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.branch, 'main');
  assert.equal(e.upstream, 'origin/main');
  assert.equal(e.ahead, 0);
  assert.equal(e.behind, 0);
  assert.equal(e.dirty, 0);
  assert.equal(e.fetched, undefined);

  // fetch=true 后 behind 更新为 2
  r = await statuses([other], true);
  assert.equal(r.status, 200);
  e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.fetched, true, JSON.stringify(e));
  assert.equal(e.fetchError, undefined);
  assert.equal(e.ahead, 0);
  assert.equal(e.behind, 2);
  assert.equal(e.branch, 'main');
  assert.equal(e.upstream, 'origin/main');
  assert.equal(e.dirty, 0);

  // 本地再提交 1 个：ahead 1, behind 2（fetch:false 不应改变）
  fs.writeFileSync(path.join(other, 'local.txt'), 'local\n');
  commitAll(other, 'local');
  r = await statuses([other], false);
  assert.equal(r.status, 200);
  e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.fetched, undefined);
  assert.equal(e.ahead, 1);
  assert.equal(e.behind, 2);
  assert.equal(e.dirty, 0);

  // main 干净且同步
  r = await statuses([main]);
  e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.ahead, 0);
  assert.equal(e.behind, 0);
  assert.equal(e.dirty, 0);

  // detached HEAD -> branch null
  const detached = newRepo('detached');
  fs.writeFileSync(path.join(detached, 'x.txt'), 'x\n');
  commitAll(detached, 'x');
  gitSync(detached, ['checkout', '-q', '--detach', 'HEAD']);
  r = await statuses([detached]);
  e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.isRepo, true);
  assert.equal(e.branch, null);
  assert.equal(e.upstream, null);
  assert.equal(e.ahead, 0);
  assert.equal(e.behind, 0);
  assert.equal(e.dirty, 0);
});

test('repos/statuses: fetch=true tolerates no-remote/bad-remote/non-repo and returns local status', async () => {
  // 无远端仓库（有未提交改动）
  const noRemote = newRepo('no-remote');
  fs.writeFileSync(path.join(noRemote, 'a.txt'), 'a\n');
  commitAll(noRemote, 'init');
  fs.writeFileSync(path.join(noRemote, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(noRemote, 'new.txt'), 'new\n');

  // 坏远端仓库（fetch 失败但本地状态仍需返回）
  const badRemote = newRepo('bad-remote');
  fs.writeFileSync(path.join(badRemote, 'f.txt'), 'f\n');
  commitAll(badRemote, 'init');
  fs.writeFileSync(path.join(badRemote, 'f.txt'), 'f changed\n');
  const badUrl = 'file:///' + path.join(TMP, 'does-not-exist-' + (++seq) + '.git').replace(/\\/g, '/');
  gitSync(badRemote, ['remote', 'add', 'origin', badUrl]);

  // 正常仓库（有远端且同步）
  const bare = makeBare('batch-remote');
  const good = newRepo('good');
  fs.writeFileSync(path.join(good, 'g.txt'), 'g\n');
  commitAll(good, 'init');
  gitSync(good, ['remote', 'add', 'origin', bare]);
  gitSync(good, ['push', '-q', '-u', 'origin', 'main']);

  const nonRepo = path.join(TMP, 'not-a-repo-batch-' + (++seq));
  fs.mkdirSync(nonRepo, { recursive: true });
  const missing = path.join(TMP, 'missing-batch-' + (++seq));

  const paths = [noRemote, badRemote, good, nonRepo, missing, badRemote];
  const r = await statuses(paths, true);
  assert.equal(r.status, 200);
  const list = r.data.statuses;
  assert.equal(list.length, paths.length);
  assert.deepEqual(list.map((s: any) => s.path), paths);

  const nr = list[0];
  assert.equal(nr.ok, true);
  assert.equal(nr.isRepo, true);
  assert.equal(nr.fetched, true, JSON.stringify(nr)); // 无远端时 git fetch --all --prune 退出 0
  assert.equal(nr.fetchError, undefined);
  assert.equal(nr.dirty, 2);
  assert.equal(nr.unstaged, 1);
  assert.equal(nr.untracked, 1);

  const br = list[1];
  assert.equal(br.ok, true, '坏远端不做整体失败');
  assert.equal(br.isRepo, true);
  assert.equal(br.fetched, false, JSON.stringify(br));
  assert.equal(typeof br.fetchError, 'string');
  assert.ok(br.fetchError.length > 0);
  assert.equal(br.fetchError.includes('\n'), false, 'fetchError 取首行');
  assert.equal(br.dirty, 1);
  assert.equal(br.unstaged, 1);
  assert.equal(br.untracked, 0);
  assert.equal(br.branch, 'main');
  assert.equal(br.operation, null);

  const gd = list[2];
  assert.equal(gd.ok, true);
  assert.equal(gd.fetched, true);
  assert.equal(gd.fetchError, undefined);
  assert.equal(gd.dirty, 0);
  assert.equal(gd.ahead, 0);
  assert.equal(gd.behind, 0);

  assert.equal(list[3].ok, false);
  assert.equal(list[3].isRepo, false);
  assert.equal(list[3].fetched, undefined);
  assert.ok(list[3].error.includes('不是 Git 仓库'));
  assert.equal(list[4].ok, false);
  assert.equal(list[4].isRepo, false);
  assert.equal(list[4].fetched, undefined);
  assert.ok(list[4].error.includes('不存在'));
  assert.deepEqual(list[5], list[1], '坏远端重复项一致');
});

test('repos/statuses: merge conflict counts conflicted=1/dirty=1 and operation=merge', async () => {
  const repo = newRepo('conflict');
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
  commitAll(repo, 'base');
  gitSync(repo, ['checkout', '-q', '-b', 'feature']);
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'feature\n');
  commitAll(repo, 'feature change');
  gitSync(repo, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'main\n');
  commitAll(repo, 'main change');
  const merge = gitRun(repo, ['merge', 'feature']);
  assert.notEqual(merge.status, 0, 'merge should conflict');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true);

  const r = await statuses([repo]);
  assert.equal(r.status, 200);
  const e = r.data.statuses[0];
  assert.equal(e.ok, true);
  assert.equal(e.isRepo, true);
  assert.equal(e.conflicted, 1);
  assert.equal(e.dirty, 1);
  assert.equal(e.untracked, 0);
  assert.equal(e.branch, 'main');
  assert.equal(e.operation, 'merge');
});
