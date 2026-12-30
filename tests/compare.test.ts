import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// 隔离：必须在加载任何 server 模块之前设置 GIT_ATLAS_HOME（repo.ts 懒读取该 env）。
const HOME_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-cmp-home-'));
process.env.GIT_ATLAS_HOME = path.join(HOME_ROOT, 'state');
const { rememberRepo, forgetRepo } = await import('../server/git/repo.ts');
const { registerOpsRoutes } = await import('../server/routes/ops.ts');
const { registerCoreRoutes } = await import('../server/routes/core.ts');
const { registerActionRoutes } = await import('../server/routes/actions.ts');
const { HttpError } = await import('../server/errors.ts');
const { commitChanges } = await import('../server/git/worktree.ts');
const { runAction } = await import('../server/git/actions.ts');
const { ACTION_BY_ID } = await import('../shared/actions.ts');

const tempDirs: string[] = [];
const registered: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `git-atlas-cmp-test-${prefix}-`));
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
  gitSync(dir, ['config', 'user.name', 'Atlas Test']);
  gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'tag.gpgsign', 'false']);
  gitSync(dir, ['config', 'core.autocrlf', 'false']);
  return registerRepo(dir);
}

function writeRepoFile(repo: string, rel: string, content: string | Buffer): void {
  const abs = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function readRepoFile(repo: string, rel: string): string {
  return fs.readFileSync(path.join(repo, ...rel.split('/')), 'utf8');
}

function readRepoBytes(repo: string, rel: string): Buffer {
  return fs.readFileSync(path.join(repo, ...rel.split('/')));
}

function headSha(repo: string): string {
  return gitSync(repo, ['rev-parse', 'HEAD']).trim();
}

function commitFile(repo: string, rel: string, content: string, msg: string): string {
  writeRepoFile(repo, rel, content);
  gitSync(repo, ['add', '--', rel]);
  gitSync(repo, ['commit', '-m', msg]);
  return headSha(repo);
}

function commitAll(repo: string, msg: string): string {
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '--allow-empty', '-m', msg]);
  return headSha(repo);
}

function rawDiff(repo: string, rel: string, cached = false): string {
  const args = cached ? ['diff', '--cached'] : ['diff'];
  return gitSync(repo, [...args, '--no-color', '--no-ext-diff', '--unified=3', '--', rel]);
}

function firstHunk(diff: string): { header: string; body: string[] } {
  const lines = diff.split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const first = lines.findIndex((l) => l.startsWith('@@ '));
  assert.ok(first >= 0, 'diff 应包含 hunk: ' + JSON.stringify(diff));
  const body: string[] = [];
  for (let i = first + 1; i < lines.length; i++) {
    if (lines[i].startsWith('@@ ')) break;
    body.push(lines[i]);
  }
  return { header: lines[first], body };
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
// 测试里两次 HTTP 请求间隔可能超过 Node 默认 5s keep-alive 超时，避免复用已被服务端关闭的 socket 触发 ECONNRESET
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

async function post(p: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(baseUrl + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { status: r.status, body: parsed };
}

function qs(params: Record<string, string | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.set(k, v);
  return u.toString();
}

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const r of registered) {
    try { forgetRepo(r); } catch { /* ignore */ }
  }
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(HOME_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ============================================================================
// compare / compare-file
// ============================================================================

function makeCompareRepo(): { repo: string; c1: string; fSha: string; mSha: string } {
  const repo = initRepo('compare');
  writeRepoFile(repo, 'a.txt', 'one\ntwo\nthree\n');
  writeRepoFile(repo, 'keep.txt', 'k1\n');
  writeRepoFile(repo, 'old.txt', 'rename-me\nsame\n');
  writeRepoFile(repo, 'del.txt', 'bye\n');
  writeRepoFile(repo, 'img.bin', Buffer.from([0, 1, 2, 3, 0, 255, 10, 20]));
  const c1 = commitAll(repo, 'base');
  gitSync(repo, ['tag', '-a', 'v1', '-m', 'tag v1']);

  gitSync(repo, ['checkout', '-b', 'feature']);
  writeRepoFile(repo, 'a.txt', 'ONE\ntwo\nthree\nfour\n');
  fs.rmSync(path.join(repo, 'old.txt'));
  writeRepoFile(repo, 'new.txt', 'rename-me\nsame\n');
  fs.rmSync(path.join(repo, 'del.txt'));
  writeRepoFile(repo, 'added.txt', 'x\ny\n');
  writeRepoFile(repo, 'img.bin', Buffer.from([0, 9, 8, 7, 0, 255, 1, 2]));
  const fSha = commitAll(repo, 'feature change');

  gitSync(repo, ['checkout', 'main']);
  writeRepoFile(repo, 'keep.txt', 'k2\n');
  const mSha = commitAll(repo, 'main change');
  return { repo, c1, fSha, mSha };
}

test('compare: branch 模式 merge-base..head，重命名/二进制/统计/patch/commits 正确', async () => {
  const { repo, c1, fSha, mSha } = makeCompareRepo();
  const res = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'feature' }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = res.body;
  assert.equal(r.mode, 'branch');
  assert.deepEqual(r.base, { ref: 'main', sha: mSha });
  assert.deepEqual(r.head, { ref: 'feature', sha: fSha });
  assert.equal(r.mergeBase, c1);
  const byPath = new Map<string, any>(r.files.map((f: any) => [f.path, f]));
  assert.equal(r.files.length, 5);
  assert.deepEqual(byPath.get('a.txt'), { path: 'a.txt', status: 'modified', additions: 2, deletions: 1, binary: false });
  assert.deepEqual(byPath.get('added.txt'), { path: 'added.txt', status: 'added', additions: 2, deletions: 0, binary: false });
  assert.deepEqual(byPath.get('del.txt'), { path: 'del.txt', status: 'deleted', additions: 0, deletions: 1, binary: false });
  assert.deepEqual(byPath.get('img.bin'), { path: 'img.bin', status: 'binary', additions: 0, deletions: 0, binary: true });
  assert.deepEqual(byPath.get('new.txt'), { path: 'new.txt', oldPath: 'old.txt', status: 'renamed', additions: 0, deletions: 0, binary: false });
  assert.equal(r.binary, true);
  assert.deepEqual(r.stats, { files: 5, additions: 4, deletions: 2, commits: 1 });
  assert.equal(r.commits.length, 1);
  const c = r.commits[0];
  assert.equal(c.sha, fSha);
  assert.equal(c.shortSha, fSha.slice(0, 7));
  assert.equal(c.subject, 'feature change');
  assert.deepEqual(c.author, { name: 'Atlas Test', email: 'atlas@example.com' });
  assert.ok(Array.isArray(c.parents) && c.parents.includes(c1));
  assert.ok(typeof c.date === 'string' && c.date.length > 10);
  assert.ok(Array.isArray(c.refs));
  assert.ok(c.refs.some((ref: any) => ref.name === 'feature' && ref.type === 'branch'));
  assert.ok(r.patch.includes('diff --git a/a.txt b/a.txt'));
  assert.ok(r.patch.includes('rename from old.txt'));
  assert.ok(r.patch.includes('rename to new.txt'));
  assert.ok(r.patch.includes('Binary files'));
  assert.ok(r.patch.includes('@@'));
  assert.ok(r.patch.includes('-one'));
  assert.ok(r.patch.includes('+ONE'));
});

test('compare: commit 模式 base..head，mergeBase=null，且保留 base 独有改动', async () => {
  const { repo, c1, mSha } = makeCompareRepo();
  const res = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'feature', mode: 'commit' }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.mode, 'commit');
  assert.equal(res.body.mergeBase, null);
  assert.equal(res.body.base.sha, mSha);
  const keep = res.body.files.find((f: any) => f.path === 'keep.txt');
  assert.equal(keep.status, 'modified');
  assert.equal(keep.additions, 1);
  assert.equal(keep.deletions, 1);
  assert.equal(res.body.files.length, 6);
  assert.equal(res.body.stats.commits, 1);
  assert.equal(res.body.commits[0].subject, 'feature change');
  assert.ok(res.body.patch.includes('diff --git a/keep.txt b/keep.txt'));
  assert.ok(res.body.patch.includes('-k2'));
  assert.ok(res.body.patch.includes('+k1'));

  // commit 模式用 v1 标签与 HEAD~1 / 短 SHA / 完整 SHA 解析
  const byTag = await get('/api/history/compare?' + qs({ repo, base: 'v1', head: 'feature', mode: 'commit' }));
  assert.equal(byTag.status, 200, JSON.stringify(byTag.body));
  assert.equal(byTag.body.base.ref, 'v1');
  assert.equal(byTag.body.base.sha, c1);
  assert.equal(byTag.body.mergeBase, null);
  const fSha = byTag.body.head.sha;
  const byShort = await get('/api/history/compare?' + qs({ repo, base: c1, head: fSha.slice(0, 7), mode: 'branch' }));
  assert.equal(byShort.status, 200, JSON.stringify(byShort.body));
  assert.equal(byShort.body.head.ref, fSha.slice(0, 7));
  assert.equal(byShort.body.head.sha, fSha);
  assert.equal(byShort.body.mergeBase, c1);
  const byHeadTilde = await get('/api/history/compare?' + qs({ repo, base: 'HEAD~1', head: 'feature', mode: 'branch' }));
  assert.equal(byHeadTilde.status, 200, JSON.stringify(byHeadTilde.body));
  assert.equal(byHeadTilde.body.base.ref, 'HEAD~1');
  assert.equal(byHeadTilde.body.base.sha, c1);
  assert.equal(byHeadTilde.body.mergeBase, c1);
});

test('compare: 相同/空 diff 返回空结果，非法 ref/mode 返回 4xx 中文错误', async () => {
  const { repo, mSha } = makeCompareRepo();
  const same = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'main', mode: 'commit' }));
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.files, []);
  assert.deepEqual(same.body.commits, []);
  assert.equal(same.body.patch, '');
  assert.equal(same.body.binary, false);
  assert.deepEqual(same.body.stats, { files: 0, additions: 0, deletions: 0, commits: 0 });
  assert.equal(same.body.mergeBase, null);
  assert.equal(same.body.base.sha, mSha);
  assert.equal(same.body.head.sha, mSha);

  const sameBranch = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'main' }));
  assert.equal(sameBranch.status, 200);
  assert.deepEqual(sameBranch.body.files, []);
  assert.equal(sameBranch.body.mergeBase, mSha);

  const badRef = await get('/api/history/compare?' + qs({ repo, base: 'no-such-ref', head: 'main' }));
  assert.equal(badRef.status, 422);
  assert.ok(/无效的 base/.test(badRef.body.error), JSON.stringify(badRef.body));
  const badHead = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'nope' }));
  assert.equal(badHead.status, 422);
  assert.ok(/无效的 head/.test(badHead.body.error));
  const dash = await get('/api/history/compare?' + qs({ repo, base: '-evil', head: 'main' }));
  assert.equal(dash.status, 400);
  const missing = await get('/api/history/compare?' + qs({ repo, base: 'main' }));
  assert.equal(missing.status, 400);
  const badMode = await get('/api/history/compare?' + qs({ repo, base: 'main', head: 'feature', mode: 'weird' }));
  assert.equal(badMode.status, 400);

  // 无共同祖先的两个孤立分支
  const orphanRepo = initRepo('compare-orphan');
  writeRepoFile(orphanRepo, 'x.txt', 'x\n');
  commitAll(orphanRepo, 'root');
  gitSync(orphanRepo, ['checkout', '--orphan', 'other']);
  gitSync(orphanRepo, ['rm', '-rf', '.']);
  writeRepoFile(orphanRepo, 'y.txt', 'y\n');
  commitAll(orphanRepo, 'other root');
  const noBase = await get('/api/history/compare?' + qs({ repo: orphanRepo, base: 'main', head: 'other', mode: 'branch' }));
  assert.equal(noBase.status, 422);
  assert.ok(/共同祖先/.test(noBase.body.error), JSON.stringify(noBase.body));
});

test('compare: commits 最多 200 条', async () => {
  const repo = initRepo('compare-many');
  const start = commitAll(repo, 'start');
  gitSync(repo, ['tag', 'startPoint']);
  // 用 git fast-import 一次进程生成 205 个空提交（逐次 spawn git commit 在 Windows 上过慢）
  const lines: string[] = [];
  for (let i = 0; i < 205; i++) {
    const msg = `c${i}`;
    lines.push('commit refs/heads/many');
    lines.push(`mark :${i + 1}`);
    lines.push(`committer Atlas Test <atlas@example.com> ${1700000000 + i} +0000`);
    lines.push(`data ${Buffer.byteLength(msg, 'utf8')}`);
    lines.push(msg);
    lines.push(i === 0 ? `from ${start}` : `from :${i}`);
    lines.push('');
  }
  execFileSync('git', ['fast-import', '--quiet'], {
    cwd: repo,
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(gitSync(repo, ['rev-list', '--count', 'startPoint..many']).trim(), '205');
  const res = await get('/api/history/compare?' + qs({ repo, base: 'startPoint', head: 'many', mode: 'branch' }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.commits.length, 200);
  assert.equal(res.body.stats.commits, 200);
  assert.equal(res.body.commits[0].subject, 'c204');
  assert.equal(res.body.commits[199].subject, 'c5');
  assert.deepEqual(res.body.files, []);
  assert.equal(res.body.patch, '');
});

test('compare-file: 普通文件/重命名/二进制/非法路径与不在差异中的文件', async () => {
  const { repo } = makeCompareRepo();
  const base = { repo, base: 'main', head: 'feature' };
  const a = await get('/api/history/compare-file?' + qs({ ...base, path: 'a.txt' }));
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.path, 'a.txt');
  assert.equal(a.body.status, 'modified');
  assert.equal(a.body.binary, false);
  assert.equal(a.body.additions, 2);
  assert.equal(a.body.deletions, 1);
  assert.ok(a.body.unified.includes('diff --git a/a.txt b/a.txt'));
  assert.ok(a.body.unified.includes('-one'));
  assert.ok(a.body.unified.includes('+ONE'));
  assert.ok(a.body.unified.includes('@@'));
  assert.equal(a.body.oldPath, undefined);

  const ren = await get('/api/history/compare-file?' + qs({ ...base, path: 'new.txt' }));
  assert.equal(ren.status, 200, JSON.stringify(ren.body));
  assert.equal(ren.body.path, 'new.txt');
  assert.equal(ren.body.oldPath, 'old.txt');
  assert.equal(ren.body.status, 'renamed');
  assert.ok(ren.body.unified.includes('rename from old.txt'));
  assert.ok(ren.body.unified.includes('rename to new.txt'));
  assert.equal(ren.body.binary, false);

  const renOld = await get('/api/history/compare-file?' + qs({ ...base, path: 'old.txt' }));
  assert.equal(renOld.status, 200, JSON.stringify(renOld.body));
  assert.equal(renOld.body.path, 'new.txt');
  assert.equal(renOld.body.oldPath, 'old.txt');

  const bin = await get('/api/history/compare-file?' + qs({ ...base, path: 'img.bin' }));
  assert.equal(bin.status, 200, JSON.stringify(bin.body));
  assert.equal(bin.body.binary, true);
  assert.equal(bin.body.status, 'binary');
  assert.equal(bin.body.additions, 0);
  assert.equal(bin.body.deletions, 0);
  assert.ok(bin.body.unified.includes('Binary files'));

  const untouched = await get('/api/history/compare-file?' + qs({ ...base, path: 'keep.txt' }));
  assert.equal(untouched.status, 404);
  assert.equal(untouched.body.code, 'FILE_NOT_IN_DIFF');

  const escape = await get('/api/history/compare-file?' + qs({ ...base, path: '../secret' }));
  assert.equal(escape.status, 400);
  const badRef = await get('/api/history/compare-file?' + qs({ repo, base: 'ghost', head: 'feature', path: 'a.txt' }));
  assert.equal(badRef.status, 422);
});

// ============================================================================
// grep
// ============================================================================

function makeGrepRepo(): { repo: string; v1: string } {
  const repo = initRepo('grep');
  writeRepoFile(repo, 'search.txt', 'alpha foo\nBeta FOO\ncrlf foo\r\ngamma\n');
  writeRepoFile(repo, 'nested/deep.txt', 'one\ntwo\nfoo nested\n');
  writeRepoFile(repo, 'binary.dat', Buffer.from([102, 111, 111, 0, 1, 2, 3]));
  const many: string[] = [];
  for (let i = 0; i < 210; i++) many.push('needle');
  writeRepoFile(repo, 'many.txt', many.join('\n') + '\n');
  const v1 = commitAll(repo, 'grep base');
  gitSync(repo, ['tag', 'v1']);
  writeRepoFile(repo, 'after.txt', 'foo in new commit\n');
  commitAll(repo, 'add foo file');
  return { repo, v1 };
}

test('grep: 工作区固定字符串搜索、CRLF 清理、跳过二进制、q/query 参数', async () => {
  const { repo } = makeGrepRepo();
  const res = await get('/api/history/grep?' + qs({ repo, q: 'foo' }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.query, 'foo');
  assert.equal(res.body.ref, null);
  assert.equal(res.body.truncated, false);
  const matches = res.body.matches as { path: string; line: number; text: string }[];
  assert.deepEqual(matches, [
    { path: 'after.txt', line: 1, text: 'foo in new commit' },
    { path: 'nested/deep.txt', line: 3, text: 'foo nested' },
    { path: 'search.txt', line: 1, text: 'alpha foo' },
    { path: 'search.txt', line: 3, text: 'crlf foo' },
  ]);

  // query= 参数（前端 api.grep 使用）等价
  const viaQuery = await get('/api/history/grep?' + qs({ repo, query: 'foo' }));
  assert.equal(viaQuery.status, 200, JSON.stringify(viaQuery.body));
  assert.equal(viaQuery.body.query, 'foo');
  assert.deepEqual(viaQuery.body.matches, matches);

  // 固定字符串：.* 不作正则
  const fixed = await get('/api/history/grep?' + qs({ repo, q: '.*' }));
  assert.equal(fixed.status, 200);
  assert.deepEqual(fixed.body.matches, []);
  assert.equal(fixed.body.truncated, false);
});

test('grep: ref（HEAD/标签/短 SHA）前缀剥离，无匹配返回空数组，200 条截断', async () => {
  const { repo, v1 } = makeGrepRepo();
  const headRes = await get('/api/history/grep?' + qs({ repo, query: 'foo', ref: 'HEAD' }));
  assert.equal(headRes.status, 200, JSON.stringify(headRes.body));
  assert.equal(headRes.body.ref, 'HEAD');
  assert.deepEqual(headRes.body.matches.map((m: any) => m.path), ['after.txt', 'nested/deep.txt', 'search.txt', 'search.txt']);
  assert.ok(headRes.body.matches.every((m: any) => !m.path.startsWith('HEAD:')));

  const tagRes = await get('/api/history/grep?' + qs({ repo, q: 'foo', ref: 'v1' }));
  assert.equal(tagRes.status, 200, JSON.stringify(tagRes.body));
  assert.equal(tagRes.body.ref, 'v1');
  assert.deepEqual(tagRes.body.matches.map((m: any) => m.path), ['nested/deep.txt', 'search.txt', 'search.txt']);
  assert.equal(tagRes.body.matches[2].text, 'crlf foo');

  const shaRes = await get('/api/history/grep?' + qs({ repo, q: 'foo', ref: v1.slice(0, 7) }));
  assert.equal(shaRes.status, 200, JSON.stringify(shaRes.body));
  assert.equal(shaRes.body.ref, v1.slice(0, 7));
  assert.deepEqual(shaRes.body.matches.map((m: any) => m.path), ['nested/deep.txt', 'search.txt', 'search.txt']);

  const none = await get('/api/history/grep?' + qs({ repo, q: 'no-such-string-zzz', ref: 'HEAD' }));
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.deepEqual(none.body.matches, []);
  assert.equal(none.body.truncated, false);

  const trunc = await get('/api/history/grep?' + qs({ repo, q: 'needle', ref: 'HEAD' }));
  assert.equal(trunc.status, 200, JSON.stringify(trunc.body));
  assert.equal(trunc.body.matches.length, 200);
  assert.equal(trunc.body.truncated, true);
  assert.equal(trunc.body.matches[0].path, 'many.txt');
  assert.equal(trunc.body.matches[0].line, 1);
  assert.equal(trunc.body.matches[199].line, 200);
  assert.equal(trunc.body.matches[199].text, 'needle');

  const truncWorktree = await get('/api/history/grep?' + qs({ repo, q: 'needle' }));
  assert.equal(truncWorktree.status, 200);
  assert.equal(truncWorktree.body.matches.length, 200);
  assert.equal(truncWorktree.body.truncated, true);
});

test('grep: 空/超长/换行/非法 ref 报错 4xx', async () => {
  const { repo } = makeGrepRepo();
  for (const p of [
    { repo },
    { repo, q: '' },
    { repo, q: '   ' },
    { repo, q: 'x'.repeat(1001) },
    { repo, q: 'foo\nbar' },
    { repo, q: 'foo\rbar' },
    { repo, q: 'foo', ref: '-evil' },
  ]) {
    const res = await get('/api/history/grep?' + qs(p));
    assert.equal(res.status, 400, JSON.stringify(p) + ' -> ' + JSON.stringify(res.body));
  }
  const badRef = await get('/api/history/grep?' + qs({ repo, q: 'foo', ref: 'no-such-ref' }));
  assert.equal(badRef.status, 422);
  assert.ok(/无效的 ref/.test(badRef.body.error), JSON.stringify(badRef.body));
});

// ============================================================================
// blob
// ============================================================================

test('blob: 按提交返回原始字节、Content-Type 推断、路径与 ref 校验、10MB 上限', async () => {
  const repo = initRepo('blob');
  const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
  writeRepoFile(repo, 'image.png', png1);
  writeRepoFile(repo, 'nested/a.png', Buffer.from([5, 6, 7]));
  writeRepoFile(repo, 'pic.jpg', Buffer.from([0xff, 0xd8, 0xff, 1]));
  writeRepoFile(repo, 'photo.JPG', Buffer.from([0xff, 0xd8, 0xff, 2]));
  writeRepoFile(repo, 'pic.jpeg', Buffer.from([0xff, 0xd8, 0xff, 3]));
  writeRepoFile(repo, 'anim.gif', Buffer.from('GIF89a'));
  writeRepoFile(repo, 'pic.webp', Buffer.from('RIFFxxxxWEBP'));
  writeRepoFile(repo, 'icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeRepoFile(repo, 'data.bin', Buffer.from([0, 1, 2, 3]));
  const b1 = commitAll(repo, 'blob v1');
  writeRepoFile(repo, 'image.png', png2);
  const b2 = commitAll(repo, 'blob v2');
  // 工作区脏改，确认读取的是提交版本而非工作区
  writeRepoFile(repo, 'image.png', Buffer.from([7, 7, 7]));

  const raw = await fetch(baseUrl + '/api/history/blob?' + qs({ repo, sha: b1, path: 'image.png' }));
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('content-type'), 'image/png');
  assert.equal(raw.headers.get('content-length'), String(png1.length));
  const bytes = Buffer.from(await raw.arrayBuffer());
  assert.deepEqual([...bytes], [...png1]);

  const raw2 = await fetch(baseUrl + '/api/history/blob?' + qs({ repo, sha: 'HEAD', path: 'image.png' }));
  assert.equal(raw2.status, 200);
  assert.deepEqual([...Buffer.from(await raw2.arrayBuffer())], [...png2]);
  const rawShort = await fetch(baseUrl + '/api/history/blob?' + qs({ repo, sha: b2.slice(0, 7), path: 'image.png' }));
  assert.equal(rawShort.status, 200);
  assert.deepEqual([...Buffer.from(await rawShort.arrayBuffer())], [...png2]);

  const types: [string, string, string | null][] = [
    ['pic.jpg', 'image/jpeg', b1],
    ['photo.JPG', 'image/jpeg', b1],
    ['pic.jpeg', 'image/jpeg', b1],
    ['anim.gif', 'image/gif', b1],
    ['pic.webp', 'image/webp', b1],
    ['icon.svg', 'image/svg+xml', b1],
    ['data.bin', 'application/octet-stream', b1],
    ['nested/a.png', 'image/png', b1],
  ];
  for (const [p, ct, sha] of types) {
    const rr = await fetch(baseUrl + '/api/history/blob?' + qs({ repo, sha: sha!, path: p }));
    assert.equal(rr.status, 200, p);
    assert.equal(rr.headers.get('content-type'), ct, p);
    await rr.arrayBuffer();
  }
  const svgRes = await fetch(baseUrl + '/api/history/blob?' + qs({ repo, sha: b1, path: 'icon.svg' }));
  assert.equal(await svgRes.text(), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

  const missing = await get('/api/history/blob?' + qs({ repo, sha: b1, path: 'nope.png' }));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'FILE_NOT_FOUND');
  const dir = await get('/api/history/blob?' + qs({ repo, sha: b1, path: 'nested' }));
  assert.equal(dir.status, 400);
  assert.equal(dir.body.code, 'NOT_A_FILE');
  const escape = await get('/api/history/blob?' + qs({ repo, sha: b1, path: '../secret' }));
  assert.equal(escape.status, 400);
  const absPath = await get('/api/history/blob?' + qs({ repo, sha: b1, path: 'C:/Windows/win.ini' }));
  assert.equal(absPath.status, 400);
  const badSha = await get('/api/history/blob?' + qs({ repo, sha: 'no-such-sha', path: 'image.png' }));
  assert.equal(badSha.status, 422);
  assert.ok(/无效的 sha/.test(badSha.body.error), JSON.stringify(badSha.body));
  const dashSha = await get('/api/history/blob?' + qs({ repo, sha: '-evil', path: 'image.png' }));
  assert.equal(dashSha.status, 400);

  // 10MB 上限
  writeRepoFile(repo, 'big.bin', Buffer.alloc(10 * 1024 * 1024 + 1, 1));
  const bigCommit = commitAll(repo, 'big file');
  const big = await get('/api/history/blob?' + qs({ repo, sha: bigCommit, path: 'big.bin' }));
  assert.equal(big.status, 413, JSON.stringify(big.body));
  assert.equal(big.body.code, 'BLOB_TOO_LARGE');
});

// ============================================================================
// stage-lines
// ============================================================================

test('stage-lines: 正向多行增删 hunk 选部分行暂存，多次部分暂存后索引与工作区一致；undo 回退', async () => {
  const repo = initRepo('stage-lines-fwd');
  commitFile(repo, 'lines.txt', 'l1\nl2\nl3\nl4\nl5\nl6\n', 'base');
  writeRepoFile(repo, 'lines.txt', 'L1\nl2\nl3\nNEW\nl4\nl5\n');
  const h0 = firstHunk(rawDiff(repo, 'lines.txt'));
  assert.deepEqual(h0.body, ['-l1', '+L1', ' l2', ' l3', '+NEW', ' l4', ' l5', '-l6']);

  // 1) 只暂存新增行 +NEW（索引 4）
  let res = await post('/api/worktree/stage-lines', { repo, path: 'lines.txt', hunkIndex: 0, lines: [4] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(gitSync(repo, ['show', ':lines.txt']), 'l1\nl2\nl3\nNEW\nl4\nl5\nl6\n');
  assert.equal(readRepoFile(repo, 'lines.txt'), 'L1\nl2\nl3\nNEW\nl4\nl5\n');
  const cached1 = rawDiff(repo, 'lines.txt', true);
  assert.ok(cached1.includes('+NEW'));
  assert.ok(!cached1.includes('-l1'));
  assert.ok(!cached1.includes('-l6'));
  const unstaged1 = rawDiff(repo, 'lines.txt');
  assert.ok(unstaged1.includes('-l1'));
  assert.ok(unstaged1.includes('+L1'));
  assert.ok(unstaged1.includes('-l6'));
  assert.ok(!unstaged1.includes('+NEW'));

  // 2) 再暂存替换 line1（选 -l1/+L1），-l6 继续留在工作区
  const h1 = firstHunk(unstaged1);
  const del1 = h1.body.indexOf('-l1');
  const add1 = h1.body.indexOf('+L1');
  assert.ok(del1 >= 0 && add1 >= 0);
  res = await post('/api/worktree/stage-lines', { repo, path: 'lines.txt', hunkIndex: 0, lines: [del1, add1] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':lines.txt']), 'L1\nl2\nl3\nNEW\nl4\nl5\nl6\n');
  assert.equal(readRepoFile(repo, 'lines.txt'), 'L1\nl2\nl3\nNEW\nl4\nl5\n');
  const unstaged2 = rawDiff(repo, 'lines.txt');
  assert.ok(unstaged2.includes('-l6'));
  assert.ok(!unstaged2.includes('+L1'));
  assert.ok(!unstaged2.includes('+NEW'));

  // 3) 暂存最后的删除 -l6
  const h2 = firstHunk(unstaged2);
  const del6 = h2.body.indexOf('-l6');
  assert.ok(del6 >= 0);
  res = await post('/api/worktree/stage-lines', { repo, path: 'lines.txt', hunkIndex: 0, lines: [del6] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':lines.txt']), 'L1\nl2\nl3\nNEW\nl4\nl5\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  lines.txt\n');
  assert.equal(rawDiff(repo, 'lines.txt'), '');

  // undo（撤销最近一次 stage-lines）→ 索引回到上一步（还留 -l6）
  const undo = await post('/api/oplog/undo', { repo });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(undo.body.ok, true);
  assert.equal(undo.body.undone.action, 'stage-lines');
  assert.equal(gitSync(repo, ['show', ':lines.txt']), 'L1\nl2\nl3\nNEW\nl4\nl5\nl6\n');
  assert.equal(rawDiff(repo, 'lines.txt').includes('-l6'), true);

  // 全部撤销到最初状态（再 undo 两次）
  for (let i = 0; i < 2; i++) {
    const u = await post('/api/oplog/undo', { repo });
    assert.equal(u.status, 200, JSON.stringify(u.body));
  }
  assert.equal(gitSync(repo, ['show', ':lines.txt']), 'l1\nl2\nl3\nl4\nl5\nl6\n');
  assert.equal(rawDiff(repo, 'lines.txt', true), '');
  assert.equal(readRepoFile(repo, 'lines.txt'), 'L1\nl2\nl3\nNEW\nl4\nl5\n');
});

test('stage-lines: 连续增行/连续删行、行首与 EOF 无换行标记行', async () => {
  // 连续新增：只暂存 +X，+Y 留在工作区
  let repo = initRepo('stage-lines-add');
  commitFile(repo, 'f.txt', 'a\nb\nc\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nX\nY\nb\nc\n');
  let h = firstHunk(rawDiff(repo, 'f.txt'));
  assert.deepEqual(h.body, [' a', '+X', '+Y', ' b', ' c']);
  let res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('+X')] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nX\nb\nc\n');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nX\nY\nb\nc\n');
  assert.ok(rawDiff(repo, 'f.txt').includes('+Y'));
  assert.ok(!rawDiff(repo, 'f.txt').includes('+X'));
  assert.ok(rawDiff(repo, 'f.txt', true).includes('+X'));
  assert.ok(!rawDiff(repo, 'f.txt', true).includes('+Y'));

  // 连续删除：只暂存 -b，-c 留在工作区
  repo = initRepo('stage-lines-del');
  commitFile(repo, 'f.txt', 'a\nb\nc\nd\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nd\n');
  h = firstHunk(rawDiff(repo, 'f.txt'));
  assert.deepEqual(h.body, [' a', '-b', '-c', ' d']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('-b')] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nc\nd\n');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nd\n');
  const unstaged = rawDiff(repo, 'f.txt');
  assert.ok(unstaged.includes('-c'));
  assert.ok(!unstaged.includes('-b'));

  // 文件首行修改（行首）
  repo = initRepo('stage-lines-first');
  commitFile(repo, 'f.txt', 'first\nsecond\nthird\n', 'base');
  writeRepoFile(repo, 'f.txt', 'FIRST\nsecond\nthird\n');
  h = firstHunk(rawDiff(repo, 'f.txt'));
  assert.deepEqual(h.body, ['-first', '+FIRST', ' second', ' third']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [0, 1] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'FIRST\nsecond\nthird\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  f.txt\n');

  // EOF 无换行标记：旧文件无换行，首行改动与“末尾补换行”合并在同一 hunk
  repo = initRepo('stage-lines-eof');
  writeRepoFile(repo, 'f.txt', 'a\nb\nc');
  gitSync(repo, ['add', '--', 'f.txt']);
  gitSync(repo, ['commit', '-m', 'no newline at eof']);
  writeRepoFile(repo, 'f.txt', 'A\nb\nc\n');
  h = firstHunk(rawDiff(repo, 'f.txt'));
  assert.deepEqual(h.body, ['-a', '+A', ' b', '-c', '\\ No newline at end of file', '+c']);
  // 只暂存首行替换 -a/+A，末尾换行改动（含标记行）留在工作区
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [0, 1] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'A\nb\nc');
  assert.equal(readRepoFile(repo, 'f.txt'), 'A\nb\nc\n');
  const unstagedEof = rawDiff(repo, 'f.txt');
  assert.ok(unstagedEof.includes('\\ No newline at end of file'));
  assert.ok(unstagedEof.includes('+c'));
  assert.ok(!unstagedEof.includes('+A'));
  // 再把 EOF 换行改动（-c 与 +c）暂存，含 '\ No newline at end of file' 标记行
  const hEof = firstHunk(unstagedEof);
  assert.deepEqual(hEof.body, [' A', ' b', '-c', '\\ No newline at end of file', '+c']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [2, 4] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const cachedEof = rawDiff(repo, 'f.txt', true);
  assert.ok(cachedEof.includes('\\ No newline at end of file'));
  assert.ok(cachedEof.includes('-a'));
  assert.ok(cachedEof.includes('+A'));
  assert.ok(cachedEof.includes('+c'));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'A\nb\nc\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  f.txt\n');
});

test('stage-lines: staged=true 反选取消暂存部分行（替换/连续新增/删除），工作区保持脏状态', async () => {
  // 两个替换：只取消暂存 +B，D 的改动仍暂存
  let repo = initRepo('stage-lines-rev');
  commitFile(repo, 'f.txt', 'a\nb\nc\nd\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nB\nc\nD\n');
  gitSync(repo, ['add', '--', 'f.txt']);
  let h = firstHunk(rawDiff(repo, 'f.txt', true));
  assert.deepEqual(h.body, [' a', '-b', '+B', ' c', '-d', '+D']);
  // 取消暂存替换 b→B：同时选中 -b 与 +B（只选 +B 则只移除新增行，删除 b 仍留在索引）
  let res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('-b'), h.body.indexOf('+B')], staged: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nb\nc\nD\n');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nB\nc\nD\n');
  const cached = rawDiff(repo, 'f.txt', true);
  assert.ok(cached.includes('+D'));
  assert.ok(!cached.includes('+B'));
  assert.ok(!cached.includes('-b'));
  const unstaged = rawDiff(repo, 'f.txt');
  assert.ok(unstaged.includes('+B'));
  assert.ok(!unstaged.includes('+D'));

  // 再取消暂存替换 d→D（选中 -d 与 +D）
  h = firstHunk(cached);
  assert.deepEqual(h.body, [' a', ' b', ' c', '-d', '+D']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('-d'), h.body.indexOf('+D')], staged: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nb\nc\nd\n');
  assert.equal(rawDiff(repo, 'f.txt', true), '');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nB\nc\nD\n');
  const unstagedAll = rawDiff(repo, 'f.txt');
  assert.ok(unstagedAll.includes('+B'));
  assert.ok(unstagedAll.includes('+D'));

  // 连续新增：取消暂存 +X，+Y 仍暂存
  repo = initRepo('stage-lines-rev-add');
  commitFile(repo, 'f.txt', 'a\nb\nc\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nX\nY\nb\nc\n');
  gitSync(repo, ['add', '--', 'f.txt']);
  h = firstHunk(rawDiff(repo, 'f.txt', true));
  assert.deepEqual(h.body, [' a', '+X', '+Y', ' b', ' c']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('+X')], staged: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nY\nb\nc\n');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nX\nY\nb\nc\n');
  const cAdd = rawDiff(repo, 'f.txt', true);
  assert.ok(cAdd.includes('+Y'));
  assert.ok(!cAdd.includes('+X'));

  // 取消暂存删除行（-b）→ 索引恢复该行，工作区仍无该行
  repo = initRepo('stage-lines-rev-del');
  commitFile(repo, 'f.txt', 'a\nb\nc\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nc\n');
  gitSync(repo, ['add', '--', 'f.txt']);
  h = firstHunk(rawDiff(repo, 'f.txt', true));
  assert.deepEqual(h.body, [' a', '-b', ' c']);
  res = await post('/api/worktree/stage-lines', { repo, path: 'f.txt', hunkIndex: 0, lines: [h.body.indexOf('-b')], staged: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(gitSync(repo, ['show', ':f.txt']), 'a\nb\nc\n');
  assert.equal(rawDiff(repo, 'f.txt', true), '');
  assert.equal(readRepoFile(repo, 'f.txt'), 'a\nc\n');
  assert.ok(rawDiff(repo, 'f.txt').includes('-b'));
});

test('stage-lines: 非法 path/hunkIndex/lines 返回 4xx 且不改动 index/工作区/oplog', async () => {
  const repo = initRepo('stage-lines-invalid');
  commitFile(repo, 'f.txt', 'a\nb\nc\n', 'base');
  writeRepoFile(repo, 'f.txt', 'a\nX\nb\nc\n');
  const before = {
    status: gitSync(repo, ['status', '--porcelain']),
    index: gitSync(repo, ['ls-files', '-s']),
    cached: rawDiff(repo, 'f.txt', true),
    worktree: readRepoFile(repo, 'f.txt'),
    oplog: (await get('/api/oplog?' + qs({ repo }))).body.entries.length,
  };
  const bad: Record<string, unknown>[] = [
    { repo, path: '../escape', hunkIndex: 0, lines: [1] },
    { repo, path: 'C:/Windows/win.ini', hunkIndex: 0, lines: [1] },
    { repo, path: '.git/config', hunkIndex: 0, lines: [1] },
    { repo, path: 'nope.txt', hunkIndex: 0, lines: [0] },
    { repo, path: 'f.txt', hunkIndex: -1, lines: [1] },
    { repo, path: 'f.txt', hunkIndex: 1.5, lines: [1] },
    { repo, path: 'f.txt', hunkIndex: 'abc', lines: [1] },
    { repo, path: 'f.txt', hunkIndex: null, lines: [1] },
    { repo, path: 'f.txt', hunkIndex: true, lines: [1] },
    { repo, path: 'f.txt', hunkIndex: 99, lines: [1] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [0] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [2] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [0, 2] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [99] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: ['x'] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: [-1] },
    { repo, path: 'f.txt', hunkIndex: 0, lines: null },
    { repo, path: 'f.txt', hunkIndex: 0 },
  ];
  for (const body of bad) {
    const res = await post('/api/worktree/stage-lines', body);
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(body) + ' -> ' + res.status + ' ' + JSON.stringify(res.body));
    assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  }
  assert.equal(gitSync(repo, ['status', '--porcelain']), before.status);
  assert.equal(gitSync(repo, ['ls-files', '-s']), before.index);
  assert.equal(rawDiff(repo, 'f.txt', true), before.cached);
  assert.equal(readRepoFile(repo, 'f.txt'), before.worktree);
  assert.equal((await get('/api/oplog?' + qs({ repo }))).body.entries.length, before.oplog);
});

// ============================================================================
// restore-file
// ============================================================================

test('restore-file: 只改工作区为 sha 版本、index 不变，undo 恢复原内容；文件原本不存在时 undo 删除', async () => {
  const repo = initRepo('restore-file');
  const c1 = commitFile(repo, 'doc.txt', 'v1\n', 'c1');
  writeRepoFile(repo, 'other.txt', 'o1\n');
  gitSync(repo, ['add', '--', 'other.txt']);
  gitSync(repo, ['commit', '-m', 'c2']);
  commitFile(repo, 'doc.txt', 'v3\n', 'c3');
  commitFile(repo, 'gone.txt', 'orig\n', 'c4');
  const head = headSha(repo);

  // 工作区 dirty-worktree，index dirty
  writeRepoFile(repo, 'doc.txt', 'dirty\n');
  gitSync(repo, ['add', '--', 'doc.txt']);
  writeRepoFile(repo, 'doc.txt', 'dirty-worktree\n');
  const indexBefore = gitSync(repo, ['show', ':doc.txt']);
  assert.equal(indexBefore, 'dirty\n');

  const res = await post('/api/worktree/restore-file', { repo, path: 'doc.txt', sha: c1 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(readRepoFile(repo, 'doc.txt'), 'v1\n');
  assert.equal(gitSync(repo, ['show', ':doc.txt']), 'dirty\n');
  assert.equal(headSha(repo), head);
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'MM doc.txt\n');

  const oplog = await get('/api/oplog?' + qs({ repo }));
  assert.equal(oplog.status, 200);
  const entry = oplog.body.entries.find((e: any) => e.action === 'restore-file');
  assert.ok(entry, 'oplog 应记录 restore-file');
  assert.equal(entry.undoable, true);
  assert.equal(entry.inverse.kind, 'restore-wip');

  const undo = await post('/api/oplog/undo', { repo });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(undo.body.ok, true);
  assert.equal(undo.body.undone.action, 'restore-file');
  assert.equal(readRepoFile(repo, 'doc.txt'), 'dirty-worktree\n');
  assert.equal(gitSync(repo, ['show', ':doc.txt']), 'dirty\n');
  assert.equal(headSha(repo), head);

  // 工作区不存在（删除）的文件：恢复后 undo 应重新删除文件，index 仍保留该条目
  const gonePath = path.join(repo, 'gone.txt');
  fs.rmSync(gonePath);
  assert.equal(fs.existsSync(gonePath), false);
  const idxGone = gitSync(repo, ['ls-files', '-s', '--', 'gone.txt']);
  const r2 = await post('/api/worktree/restore-file', { repo, path: 'gone.txt', sha: 'HEAD' });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(readRepoFile(repo, 'gone.txt'), 'orig\n');
  assert.equal(gitSync(repo, ['ls-files', '-s', '--', 'gone.txt']), idxGone);
  const u2 = await post('/api/oplog/undo', { repo });
  assert.equal(u2.status, 200, JSON.stringify(u2.body));
  assert.equal(fs.existsSync(gonePath), false);
  assert.equal(gitSync(repo, ['ls-files', '-s', '--', 'gone.txt']), idxGone);
});

test('restore-file: all=true 同时覆盖暂存区与工作区，undo 恢复两者', async () => {
  const repo = initRepo('restore-file-all');
  const c1 = commitFile(repo, 'doc.txt', 'v1\n', 'c1');
  commitFile(repo, 'doc.txt', 'v2\n', 'c2');
  writeRepoFile(repo, 'doc.txt', 'staged\n');
  gitSync(repo, ['add', '--', 'doc.txt']);
  writeRepoFile(repo, 'doc.txt', 'worktree\n');

  const res = await post('/api/worktree/restore-file', { repo, path: 'doc.txt', sha: c1, all: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(readRepoFile(repo, 'doc.txt'), 'v1\n');
  assert.equal(gitSync(repo, ['show', ':doc.txt']), 'v1\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  doc.txt\n');

  const undo = await post('/api/oplog/undo', { repo });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(readRepoFile(repo, 'doc.txt'), 'worktree\n');
  assert.equal(gitSync(repo, ['show', ':doc.txt']), 'staged\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'MM doc.txt\n');
});

test('restore-file: 非法路径/sha/不存在的文件报 4xx 且不改动工作区与索引', async () => {
  const repo = initRepo('restore-file-invalid');
  const c1 = commitFile(repo, 'doc.txt', 'v1\n', 'c1');
  writeRepoFile(repo, 'sub/inside.txt', 'in\n');
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', 'add dir']);
  commitFile(repo, 'doc.txt', 'v2\n', 'c2');
  writeRepoFile(repo, 'doc.txt', 'dirty\n');
  const before = {
    status: gitSync(repo, ['status', '--porcelain']),
    index: gitSync(repo, ['ls-files', '-s']),
    worktree: readRepoFile(repo, 'doc.txt'),
    oplog: (await get('/api/oplog?' + qs({ repo }))).body.entries.length,
  };
  const cases: { body: Record<string, unknown>; status: number; code?: string }[] = [
    { body: { repo, path: '../escape', sha: c1 }, status: 400 },
    { body: { repo, path: 'C:/Windows/win.ini', sha: c1 }, status: 400 },
    { body: { repo, path: '.git/config', sha: c1 }, status: 400 },
    { body: { repo, path: 'doc.txt', sha: '-evil' }, status: 400 },
    { body: { repo, path: 'doc.txt', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }, status: 422 },
    { body: { repo, path: 'nope.txt', sha: c1 }, status: 404, code: 'FILE_NOT_FOUND' },
    { body: { repo, path: 'sub/inside.txt', sha: c1 }, status: 404, code: 'FILE_NOT_FOUND' },
    { body: { repo, path: 'sub', sha: 'HEAD' }, status: 400, code: 'NOT_A_FILE' },
    { body: { repo, path: 'doc.txt' }, status: 400 },
    { body: { repo, sha: c1 }, status: 400 },
  ];
  for (const c of cases) {
    const res = await post('/api/worktree/restore-file', c.body);
    assert.equal(res.status, c.status, JSON.stringify(c.body) + ' -> ' + JSON.stringify(res.body));
    if (c.code) assert.equal(res.body.code, c.code, JSON.stringify(c.body));
    assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  }
  assert.equal(gitSync(repo, ['status', '--porcelain']), before.status);
  assert.equal(gitSync(repo, ['ls-files', '-s']), before.index);
  assert.equal(readRepoFile(repo, 'doc.txt'), before.worktree);
  assert.equal((await get('/api/oplog?' + qs({ repo }))).body.entries.length, before.oplog);
});

// ============================================================================
// signing + commit sign
// ============================================================================

test('signing: GET/POST 读写 git config、去空白、格式白名单与外部配置检测', async () => {
  const repo = initRepo('signing');
  let res = await get('/api/repo/signing?' + qs({ repo }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { configured: false, enabled: false, format: 'openpgp', key: '' });

  res = await post('/api/repo/signing', { repo, enabled: true, key: '  ABC123  ', format: 'ssh' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { configured: true, enabled: true, format: 'ssh', key: 'ABC123' });
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'commit.gpgsign']), 'true\n');
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'tag.gpgsign']), 'true\n');
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'user.signingkey']), 'ABC123\n');
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'gpg.format']), 'ssh\n');

  res = await get('/api/repo/signing?' + qs({ repo }));
  assert.deepEqual(res.body, { configured: true, enabled: true, format: 'ssh', key: 'ABC123' });

  // 只改 format
  res = await post('/api/repo/signing', { repo, format: 'x509' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { configured: true, enabled: true, format: 'x509', key: 'ABC123' });

  // 非法 format / enabled / key
  for (const body of [
    { repo, format: 'pgp' },
    { repo, format: '' },
    { repo, format: 'pgp', key: 'K', enabled: true },
    { repo, key: 123 },
    { repo, enabled: 'true' },
  ]) {
    const bad = await post('/api/repo/signing', body);
    assert.equal(bad.status, 400, JSON.stringify(body) + ' -> ' + JSON.stringify(bad.body));
    assert.ok(bad.body.error);
  }
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'gpg.format']), 'x509\n');
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'user.signingkey']), 'ABC123\n');

  // key 全空白 → 清空，configured=false
  res = await post('/api/repo/signing', { repo, key: '   ', enabled: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { configured: false, enabled: false, format: 'x509', key: '' });
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'commit.gpgsign']), 'false\n');
  assert.equal(gitSync(repo, ['config', '--local', '--get', 'tag.gpgsign']), 'false\n');

  // 外部 git config 写入被检测
  const repo2 = initRepo('signing-detect');
  gitSync(repo2, ['config', '--local', 'commit.gpgsign', 'true']);
  gitSync(repo2, ['config', '--local', 'user.signingkey', 'EXTKEY']);
  gitSync(repo2, ['config', '--local', 'gpg.format', 'openpgp']);
  res = await get('/api/repo/signing?' + qs({ repo: repo2 }));
  assert.deepEqual(res.body, { configured: true, enabled: true, format: 'openpgp', key: 'EXTKEY' });
  gitSync(repo2, ['config', '--local', 'gpg.format', 'bogus']);
  res = await get('/api/repo/signing?' + qs({ repo: repo2 }));
  assert.equal(res.body.configured, false);
  assert.equal(res.body.format, 'bogus');
});

test('commit sign: 未配置抛 400 SIGNING_NOT_CONFIGURED 且不产生提交；配置后 -S；普通提交不受影响', async () => {
  const repo = initRepo('commit-sign');
  commitFile(repo, 'f.txt', 'a\n', 'base');
  writeRepoFile(repo, 'f.txt', 'b\n');
  gitSync(repo, ['add', '--', 'f.txt']);
  const head0 = headSha(repo);
  const count0 = gitSync(repo, ['rev-list', '--count', 'HEAD']).trim();

  // 1) 未配置密钥：HTTP /api/worktree/commit 与 /api/actions/commit 均 400 SIGNING_NOT_CONFIGURED
  for (const ep of ['/api/worktree/commit', '/api/actions/commit']) {
    const res = await post(ep, { repo, message: 'signed without key', sign: true });
    assert.equal(res.status, 400, ep + ' -> ' + JSON.stringify(res.body));
    assert.equal(res.body.code, 'SIGNING_NOT_CONFIGURED');
    assert.equal(res.body.error, '还没有配置签名密钥');
  }
  // 直接 commitChanges / runAction 同样拒绝
  await assert.rejects(
    () => commitChanges(repo, { message: 'direct signed', sign: true }),
    (e: any) => e instanceof HttpError && e.status === 400 && e.code === 'SIGNING_NOT_CONFIGURED' && e.message === '还没有配置签名密钥',
  );
  await assert.rejects(
    () => runAction(repo, 'commit', { message: 'action signed', sign: true }),
    (e: any) => e instanceof HttpError && e.status === 400 && e.code === 'SIGNING_NOT_CONFIGURED',
  );
  assert.equal(headSha(repo), head0);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), count0);
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  f.txt\n');

  // 2) 配置密钥 + 假 gpg 程序（git 自身）：-S 被传入并失败，返回 422，且不是 SIGNING_NOT_CONFIGURED
  let res = await post('/api/repo/signing', { repo, enabled: false, key: 'FAKEKEY', format: 'openpgp' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.configured, true);
  gitSync(repo, ['config', '--local', 'gpg.program', 'git']);
  res = await post('/api/worktree/commit', { repo, message: 'signed fake', sign: true });
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.notEqual(res.body.code, 'SIGNING_NOT_CONFIGURED');
  assert.ok(/签名|sign|gpg/i.test(String(res.body.error) + ' ' + String(res.body.detail ?? '')), JSON.stringify(res.body));
  assert.equal(headSha(repo), head0);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), count0);
  assert.equal(gitSync(repo, ['status', '--porcelain']), 'M  f.txt\n');

  // 3) 不传 sign / sign:false 时正常提交（即使已配置 signingkey 且 gpg.program 是假程序）
  res = await post('/api/worktree/commit', { repo, message: 'normal commit' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(/^[0-9a-f]{40}$/.test(res.body.sha));
  assert.equal(res.body.subject, 'normal commit');
  assert.notEqual(headSha(repo), head0);
  assert.equal(gitSync(repo, ['status', '--porcelain']), '');
  const head1 = headSha(repo);
  writeRepoFile(repo, 'f.txt', 'c\n');
  gitSync(repo, ['add', '--', 'f.txt']);
  res = await post('/api/actions/commit', { repo, message: 'explicit no sign', sign: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.notEqual(headSha(repo), head1);
  assert.equal(res.body.subject, 'explicit no sign');
});

// ============================================================================
// action registry
// ============================================================================

test('actions: stage-lines 与 restore-file 已注册且标记可撤销', async () => {
  const repo = initRepo('actions-registry');
  commitFile(repo, 'a.txt', 'a\n', 'base');
  const res = await get('/api/actions?' + qs({ repo }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = Array.isArray(res.body) ? res.body : res.body.actions;
  const ids = list.map((a: any) => a.id);
  assert.ok(ids.includes('stage-lines'));
  assert.ok(ids.includes('restore-file'));
  const sl = list.find((a: any) => a.id === 'stage-lines');
  assert.equal(sl.undoable, true);
  assert.equal(sl.area, 'working');
  assert.ok(sl.params.some((p: any) => p.name === 'path' && p.required === true));
  assert.ok(sl.params.some((p: any) => p.name === 'hunkIndex' && p.type === 'number' && p.required === true));
  assert.ok(sl.params.some((p: any) => p.name === 'lines' && p.required === true));
  assert.ok(sl.params.some((p: any) => p.name === 'staged' && p.type === 'boolean'));
  const rf = list.find((a: any) => a.id === 'restore-file');
  assert.equal(rf.undoable, true);
  assert.ok(rf.params.some((p: any) => p.name === 'path' && p.required === true));
  assert.ok(rf.params.some((p: any) => p.name === 'sha' && p.required === true));
  assert.equal(ACTION_BY_ID['stage-lines'].undoable, true);
  assert.equal(ACTION_BY_ID['restore-file'].undoable, true);
  assert.equal(ACTION_BY_ID['stage-hunk'].id, 'stage-hunk');
  assert.equal(ACTION_BY_ID['commit'].id, 'commit');
});
