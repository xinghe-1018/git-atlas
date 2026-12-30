import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

const HOME_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-pc-home-'));
process.env.GIT_ATLAS_HOME = path.join(HOME_ROOT, 'state');
const { rememberRepo, forgetRepo } = await import('../server/git/repo.ts');
const { registerOpsRoutes } = await import('../server/routes/ops.ts');
const { registerCoreRoutes } = await import('../server/routes/core.ts');
const { registerActionRoutes } = await import('../server/routes/actions.ts');
const { HttpError } = await import('../server/errors.ts');

const tempDirs: string[] = [];
const registered: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `git-atlas-pc-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function registerRepo(dir: string): string {
  rememberRepo(dir);
  registered.push(dir);
  return dir;
}

function initRepo(prefix: string): string {
  const dir = mkTemp(prefix);
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Atlas Local']);
  gitSync(dir, ['config', 'user.email', 'local@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'tag.gpgsign', 'false']);
  return registerRepo(dir);
}

function writeFileRepo(repo: string, rel: string, content: string): void {
  const abs = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function commitFiles(repo: string, files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) writeFileRepo(repo, rel, content);
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', message]);
  return gitSync(repo, ['rev-parse', 'HEAD']).trim();
}

function configureClone(dir: string): void {
  gitSync(dir, ['config', 'user.name', 'Atlas Cloud']);
  gitSync(dir, ['config', 'user.email', 'cloud@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'tag.gpgsign', 'false']);
  registerRepo(dir);
}

function makeFork() {
  const remote = mkTemp('remote');
  gitSync(remote, ['init', '--bare', '-b', 'main']);
  const repo = initRepo('local');
  commitFiles(repo, { 'README.md': 'base\n', 'shared.txt': 'one\ntwo\n' }, 'base commit');
  gitSync(repo, ['remote', 'add', 'origin', remote]);
  gitSync(repo, ['push', '-u', 'origin', 'main']);
  const other = mkTemp('other');
  gitSync(other, ['clone', remote, '.']);
  configureClone(other);
  return { remote, repo, other };
}

const app = express();
app.use(express.json());
registerCoreRoutes(app);
registerOpsRoutes(app);
registerActionRoutes(app);
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err)) {
      if (!['name', 'status', 'code', 'detail', 'command', 'message', 'stack'].includes(k) && v !== undefined) extra[k] = v;
    }
    res.status(err.status).json({ ...extra, error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: (err as Error)?.message || 'err' });
});
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', () => resolve()));
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
const addr = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${addr.port}`;

async function get(p: string): Promise<{ status: number; body: any }> {
  const r = await fetch(baseUrl + p);
  const text = await r.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* raw */ }
  return { status: r.status, body };
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.set(k, String(v));
  return u.toString();
}

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const r of registered) { try { forgetRepo(r); } catch { /* ignore */ } }
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(HOME_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('project-compare: 无远端返回 NO_REMOTE，空仓库返回 LOCAL_EMPTY', async () => {
  const repo = initRepo('no-remote');
  commitFiles(repo, { 'a.txt': 'a\n' }, 'first');
  let res = await get('/api/project-compare?' + qs({ repo }));
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, 'NO_REMOTE');
  assert.equal(res.body.error, '这个项目还没有连接云端');

  const remote = mkTemp('empty-remote');
  gitSync(remote, ['init', '--bare', '-b', 'main']);
  const empty = initRepo('empty-local');
  gitSync(empty, ['remote', 'add', 'origin', remote]);
  res = await get('/api/project-compare?' + qs({ repo: empty }));
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.equal(res.body.code, 'LOCAL_EMPTY');
});

test('project-compare: 自动获取云端并对比本地领先/云端领先/文件差异', async () => {
  const { repo, other } = makeFork();
  commitFiles(repo, { 'README.md': 'base\nlocal\n', 'local.txt': 'L1\nL2\n', 'shared.txt': 'one\n' }, 'local work');
  const localSha = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  commitFiles(other, { 'README.md': 'base\ncloud\n', 'cloud.txt': 'C1\n' }, 'cloud work');
  gitSync(other, ['push', 'origin', 'main']);
  const cloudSha = gitSync(other, ['rev-parse', 'HEAD']).trim();

  const res = await get('/api/project-compare?' + qs({ repo }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body;
  assert.equal(d.repo, repo);
  assert.equal(d.local.ref, 'main');
  assert.equal(d.local.branch, 'main');
  assert.equal(d.local.sha, localSha);
  assert.equal(d.local.commit.subject, 'local work');
  assert.equal(d.local.commit.shortSha, localSha.slice(0, 7));
  assert.equal(d.local.commit.author.name, 'Atlas Local');
  assert.equal(d.cloud.remote, 'origin');
  assert.equal(d.cloud.branch, 'main');
  assert.equal(d.cloud.ref, 'origin/main');
  assert.equal(d.cloud.sha, cloudSha);
  assert.equal(d.cloud.commit.subject, 'cloud work');
  assert.equal(d.cloud.commit.author.name, 'Atlas Cloud');
  assert.equal(d.fetched, true);
  assert.equal(d.fetchError, null);
  assert.ok(!Number.isNaN(Date.parse(d.checkedAt)));
  assert.deepEqual(d.remotes.map((r: any) => r.name), ['origin']);
  assert.deepEqual(d.branches, ['main']);
  assert.equal(d.ahead.length, 1);
  assert.equal(d.ahead[0].sha, localSha);
  assert.equal(d.ahead[0].subject, 'local work');
  assert.equal(d.behind.length, 1);
  assert.equal(d.behind[0].sha, cloudSha);
  assert.equal(d.behind[0].subject, 'cloud work');
  assert.deepEqual(d.stats, { files: 4, additions: 3, deletions: 3, ahead: 1, behind: 1 });
  const byPath = new Map<string, any>(d.files.map((f: any) => [f.path, f]));
  assert.equal(byPath.get('local.txt')?.status, 'added');
  assert.equal(byPath.get('local.txt')?.additions, 2);
  assert.equal(byPath.get('cloud.txt')?.status, 'deleted');
  assert.equal(byPath.get('cloud.txt')?.deletions, 1);
  assert.equal(byPath.get('README.md')?.status, 'modified');
  assert.equal(byPath.get('README.md')?.additions, 1);
  assert.equal(byPath.get('README.md')?.deletions, 1);
  assert.equal(byPath.get('shared.txt')?.status, 'modified');
  assert.equal(byPath.get('shared.txt')?.deletions, 1);
  assert.ok(typeof d.patch === 'string' && d.patch.includes('diff --git a/local.txt b/local.txt'));
  assert.ok(d.patch.includes('+local') && d.patch.includes('-cloud') && d.patch.includes('-C1'));

  // 文件差异接口可与项目对比返回的 cloud/local sha 组合使用。
  const fileRes = await get('/api/history/compare-file?' + qs({ repo, base: d.cloud.sha, head: d.local.sha, path: 'README.md', mode: 'commit' }));
  assert.equal(fileRes.status, 200, JSON.stringify(fileRes.body));
  assert.equal(fileRes.body.additions, 1);
  assert.equal(fileRes.body.deletions, 1);
  assert.ok(fileRes.body.unified.includes('+local') && fileRes.body.unified.includes('-cloud'));

  // 云端再推一次：fetch=0 只看本地已有的远程跟踪引用（behind 仍为 1），默认 fetch 后更新为 2。
  commitFiles(other, { 'cloud.txt': 'C1\nC2\n' }, 'cloud second');
  gitSync(other, ['push', 'origin', 'main']);
  const noFetch = await get('/api/project-compare?' + qs({ repo, fetch: 0 }));
  assert.equal(noFetch.status, 200, JSON.stringify(noFetch.body));
  assert.equal(noFetch.body.fetched, false);
  assert.equal(noFetch.body.stats.behind, 1);
  const withFetch = await get('/api/project-compare?' + qs({ repo, fetch: 1 }));
  assert.equal(withFetch.status, 200, JSON.stringify(withFetch.body));
  assert.equal(withFetch.body.fetched, true);
  assert.equal(withFetch.body.stats.behind, 2);
  assert.equal(withFetch.body.stats.ahead, 1);
  assert.equal(withFetch.body.behind[0].subject, 'cloud second');
});

test('project-compare: 指定远端与云端分支，缺失分支返回 REMOTE_BRANCH_NOT_FOUND', async () => {
  const { repo, other } = makeFork();
  commitFiles(repo, { 'local.txt': 'L\n' }, 'local work');
  gitSync(other, ['checkout', '-b', 'feature']);
  commitFiles(other, { 'feature.txt': 'F\n' }, 'feature work');
  gitSync(other, ['push', 'origin', 'feature']);

  const res = await get('/api/project-compare?' + qs({ repo, remote: 'origin', branch: 'feature', fetch: 1 }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body;
  assert.equal(d.cloud.remote, 'origin');
  assert.equal(d.cloud.branch, 'feature');
  assert.equal(d.cloud.ref, 'origin/feature');
  assert.equal(d.cloud.commit.subject, 'feature work');
  assert.ok(d.branches.includes('main') && d.branches.includes('feature'));
  assert.equal(d.ahead.length, 1);
  assert.equal(d.ahead[0].subject, 'local work');
  assert.equal(d.behind.length, 1);
  assert.equal(d.behind[0].subject, 'feature work');
  assert.ok(d.files.some((f: any) => f.path === 'feature.txt' && f.status === 'deleted'));
  assert.ok(d.files.some((f: any) => f.path === 'local.txt' && f.status === 'added'));

  const missing = await get('/api/project-compare?' + qs({ repo, branch: 'no-such-branch' }));
  assert.equal(missing.status, 422, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'REMOTE_BRANCH_NOT_FOUND');

  const badRemote = await get('/api/project-compare?' + qs({ repo, remote: 'no-such-remote' }));
  assert.equal(badRemote.status, 400, JSON.stringify(badRemote.body));
});

test('project-compare: 云端不可达时保留上次同步内容并返回 fetchError', async () => {
  const { remote, repo } = makeFork();
  const moved = remote + '-moved';
  fs.renameSync(remote, moved);
  tempDirs.push(moved); // 清理时覆盖改名后的目录
  try {
    const res = await get('/api/project-compare?' + qs({ repo, fetch: 1 }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.fetched, false);
    assert.ok(typeof res.body.fetchError === 'string' && res.body.fetchError.length > 0, JSON.stringify(res.body.fetchError));
    assert.equal(res.body.cloud.ref, 'origin/main');
    assert.equal(res.body.stats.files, 0);
    assert.equal(res.body.stats.ahead, 0);
    assert.equal(res.body.stats.behind, 0);
  } finally {
    if (fs.existsSync(moved)) fs.renameSync(moved, remote);
  }
});
