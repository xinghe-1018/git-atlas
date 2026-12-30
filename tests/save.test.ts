import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { HttpError } from '../server/errors.ts';

// 先隔离 GIT_ATLAS_HOME，再动态导入依赖它的模块。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-save-'));
const STATE_HOME = path.join(TMP, 'state');
process.env.GIT_ATLAS_HOME = STATE_HOME;
process.env.GIT_AUTHOR_NAME = 'Save Test';
process.env.GIT_AUTHOR_EMAIL = 'save@example.com';
process.env.GIT_COMMITTER_NAME = 'Save Test';
process.env.GIT_COMMITTER_EMAIL = 'save@example.com';

const repoMod = await import('../server/git/repo.ts');
const { registerSaveRoutes } = await import('../server/routes/save.ts');
const pipeline = await import('../server/git/save-pipeline.ts');
const { SaveMarkerStore, SaveCommand, UndoSaveCommand, formatAutoSaveMessage, classifyCommitFailure, classifyPushFailure, redactCredentials, mapSaveFileStatus, withRepoLock } = pipeline;

const tempDirs: string[] = [TMP];
const registered: string[] = [];

function mkDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(TMP, prefix + '-'));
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
  repoMod.rememberRepo(dir);
  registered.push(dir);
  return dir;
}

function initRepo(prefix: string, opts: { identity?: boolean } = {}): string {
  const dir = mkDir(prefix);
  gitSync(dir, ['init', '-b', 'main']);
  if (opts.identity !== false) {
    gitSync(dir, ['config', 'user.name', 'Atlas Save']);
    gitSync(dir, ['config', 'user.email', 'save@example.com']);
  }
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  gitSync(dir, ['config', 'tag.gpgsign', 'false']);
  gitSync(dir, ['config', 'core.autocrlf', 'false']);
  return registerRepo(dir);
}

function initBare(name: string): string {
  const dir = path.join(mkDir('bare'), name + '.git');
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '--bare', '-b', 'main']);
  return dir;
}

function remoteUrl(dir: string): string {
  return pathToFileURL(dir).href;
}

function writeRepoFile(repo: string, rel: string, content: string): void {
  const abs = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function commitFile(repo: string, rel: string, content: string, msg: string): string {
  writeRepoFile(repo, rel, content);
  gitSync(repo, ['add', '--', rel]);
  gitSync(repo, ['commit', '-m', msg]);
  return gitSync(repo, ['rev-parse', 'HEAD']).trim();
}

const hookDirs = new Map<string, string>();

function installHook(repo: string, hookName: string, body: string): void {
  // hooks 放在仓库外，避免 save-all 把 hook 文件本身提交进去
  const dir = fs.mkdtempSync(path.join(TMP, 'hooks-'));
  tempDirs.push(dir);
  const file = path.join(dir, hookName);
  fs.writeFileSync(file, body, 'utf8');
  try { fs.chmodSync(file, 0o755); } catch { /* ignore */ }
  gitSync(repo, ['config', 'core.hooksPath', dir.replace(/\\/g, '/')]);
  hookDirs.set(repo, dir);
}

function removeHooks(repo: string): void {
  try { gitSync(repo, ['config', '--unset', 'core.hooksPath']); } catch { /* ignore */ }
  const dir = hookDirs.get(repo);
  if (dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    hookDirs.delete(repo);
  }
}

const app = express();
app.use(express.json({ limit: '8mb' }));
registerSaveRoutes(app);
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    const { name: _name, message: _message, stack: _stack, status: _status, ...extra } = err as unknown as Record<string, unknown>;
    res.status(err.status).json({ ...extra, error: err.message });
    return;
  }
  if (err && typeof err === 'object' && (err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: '请求体不是合法的 JSON', code: 'BAD_JSON' });
    return;
  }
  res.status(500).json({ error: (err as Error)?.message || 'err' });
});
const server = app.listen(0, '127.0.0.1');
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
await new Promise<void>((resolve) => server.once('listening', () => resolve()));
const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

async function post(p: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(baseUrl + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const r of registered) {
    try { repoMod.forgetRepo(r); } catch { /* ignore */ }
  }
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---------- pure helpers ----------

test('helpers: auto message, status mapping, failure classification, redaction', () => {
  assert.equal(formatAutoSaveMessage(new Date(2026, 11, 30, 9, 5)), '保存修改 · 12月30日 09:05');
  assert.equal(formatAutoSaveMessage(new Date(2026, 0, 2, 14, 30)), '保存修改 · 1月2日 14:30');
  assert.equal(mapSaveFileStatus({ indexCode: '?', worktreeCode: '?', untracked: true }), 'A');
  assert.equal(mapSaveFileStatus({ indexCode: '.', worktreeCode: 'M', untracked: false }), 'M');
  assert.equal(mapSaveFileStatus({ indexCode: 'R', worktreeCode: '.', untracked: false }), 'R');
  assert.equal(mapSaveFileStatus({ indexCode: '.', worktreeCode: 'D', untracked: false }), 'D');
  assert.equal(mapSaveFileStatus({ indexCode: 'T', worktreeCode: '.', untracked: false }), 'T');
  assert.equal(mapSaveFileStatus({ indexCode: '.', worktreeCode: '.', untracked: false }), 'M');
  assert.equal(classifyCommitFailure('pre-commit hook failed'), 'hook');
  assert.equal(classifyCommitFailure('gpg failed to sign the data'), 'signing');
  assert.equal(classifyCommitFailure('something else'), 'other');
  assert.equal(classifyPushFailure('fatal: Authentication failed for repo'), 'PUSH_AUTH_FAILED');
  assert.equal(classifyPushFailure('The requested URL returned error: 401'), 'PUSH_AUTH_FAILED');
  assert.equal(classifyPushFailure('! [rejected] main -> main (non-fast-forward)'), 'PUSH_REJECTED');
  assert.equal(classifyPushFailure('fatal: unable to access: Failed to connect'), 'PUSH_NETWORK');
  assert.equal(classifyPushFailure('weird failure'), 'PUSH_FAILED');
  assert.equal(redactCredentials('https://user:pass@host/x.git'), 'https://***@host/x.git');
  assert.equal(redactCredentials('http://token@host/x.git'), 'http://***@host/x.git');
  assert.equal(redactCredentials('https://host/x.git'), 'https://host/x.git');
});

// ---------- save basics ----------

test('save: clean repo returns created:false without commit', async () => {
  const repo = initRepo('clean');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  const res = await post('/api/worktree/save', { repo });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.created, false);
  assert.equal(res.body.commit, null);
  assert.equal('push' in res.body, false);
  assert.equal(res.body.status.clean, true);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
});

test('save: dirty tracked + untracked + deleted + renamed -> one atomic commit', async () => {
  const repo = initRepo('dirty');
  writeRepoFile(repo, 'a.txt', 'a1\n');
  writeRepoFile(repo, 'del.txt', 'gone\n');
  writeRepoFile(repo, 'oldname.txt', 'rename me\n');
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', 'base']);
  const base = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  writeRepoFile(repo, 'a.txt', 'a2\n');
  fs.rmSync(path.join(repo, 'del.txt'));
  gitSync(repo, ['mv', 'oldname.txt', 'renamed.txt']);
  writeRepoFile(repo, 'newfile.txt', 'new\n');
  const res = await post('/api/worktree/save', { repo, message: 'feat: qa' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.created, true);
  assert.equal(res.body.commit.sha, gitSync(repo, ['rev-parse', 'HEAD']).trim());
  assert.equal(res.body.commit.headBefore, base);
  assert.equal(res.body.commit.branch, 'main');
  assert.equal(res.body.commit.subject, 'feat: qa');
  assert.equal(res.body.commit.message, 'feat: qa');
  assert.equal(res.body.commit.autoMessage, false);
  assert.equal('push' in res.body, false);
  const statuses: Record<string, string> = {};
  for (const f of res.body.commit.files) statuses[f.path] = f.status;
  assert.deepEqual(statuses, { 'a.txt': 'M', 'del.txt': 'D', 'renamed.txt': 'R', 'newfile.txt': 'A' });
  assert.deepEqual(res.body.commit.undo, { available: true });
  assert.equal(res.body.status.clean, true);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
  assert.ok(!gitSync(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).includes('oldname.txt'));
  assert.ok(gitSync(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).includes('newfile.txt'));
  assert.equal(fs.existsSync(path.join(repo, 'newfile.txt')), true);
});

test('save: auto message on blank, CRLF normalization, message validation leaves index untouched', async () => {
  const repo = initRepo('message');
  commitFile(repo, 'a.txt', 'v1\n', 'base');
  writeRepoFile(repo, 'a.txt', 'v2\n');
  const auto = await post('/api/worktree/save', { repo, message: '   ' });
  assert.equal(auto.status, 200, JSON.stringify(auto.body));
  assert.equal(auto.body.commit.autoMessage, true);
  assert.match(auto.body.commit.message, /^保存修改 · \d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  assert.equal(auto.body.commit.subject, auto.body.commit.message);
  assert.equal(gitSync(repo, ['log', '-1', '--format=%s']).trim(), auto.body.commit.message);
  const headAfterAuto = auto.body.commit.sha;

  writeRepoFile(repo, 'a.txt', 'v3\n');
  const multi = await post('/api/worktree/save', { repo, message: 'line1\r\n\r\nbody line' });
  assert.equal(multi.status, 200, JSON.stringify(multi.body));
  assert.equal(multi.body.commit.autoMessage, false);
  assert.equal(multi.body.commit.message, 'line1\n\nbody line');
  assert.equal(multi.body.commit.subject, 'line1');
  assert.match(gitSync(repo, ['log', '-1', '--format=%B']), /body line/);
  assert.notEqual(multi.body.commit.sha, headAfterAuto);

  writeRepoFile(repo, 'a.txt', 'v4\n');
  const headBeforeBad = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  const tooLong = await post('/api/worktree/save', { repo, message: 'x'.repeat(20001) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, 'BAD_REQUEST');
  const nul = await post('/api/worktree/save', { repo, message: 'a\u0000b' });
  assert.equal(nul.status, 400);
  assert.equal(nul.body.code, 'BAD_REQUEST');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), headBeforeBad);
  assert.equal(gitSync(repo, ['diff', '--cached', '--name-only']).trim(), '');
  assert.equal(gitSync(repo, ['diff', '--name-only']).trim(), 'a.txt');
});

test('save: includeUntracked:false commits tracked only; ignored files never added', async () => {
  const repo = initRepo('partial');
  commitFile(repo, 'a.txt', 'a1\n', 'base');
  writeRepoFile(repo, 'u.txt', 'untracked\n');
  writeRepoFile(repo, 'a.txt', 'a2\n');
  const first = await post('/api/worktree/save', { repo, includeUntracked: false, message: 'tracked only' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.created, true);
  assert.deepEqual(first.body.commit.files, [{ path: 'a.txt', status: 'M' }]);
  assert.equal(first.body.status.counts.untracked, 1);
  assert.ok(!gitSync(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).includes('u.txt'));
  const again = await post('/api/worktree/save', { repo, includeUntracked: false });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.created, false);
  assert.equal(again.body.commit, null);
  assert.equal(again.body.status.counts.untracked, 1);
  const third = await post('/api/worktree/save', { repo, message: 'add untracked' });
  assert.equal(third.status, 200, JSON.stringify(third.body));
  assert.equal(third.body.created, true);
  assert.deepEqual(third.body.commit.files, [{ path: 'u.txt', status: 'A' }]);
  assert.equal(third.body.status.clean, true);

  const repo2 = initRepo('ignored');
  writeRepoFile(repo2, '.gitignore', 'ignored.txt\n');
  writeRepoFile(repo2, 'a.txt', 'a1\n');
  gitSync(repo2, ['add', '-A']);
  gitSync(repo2, ['commit', '-m', 'base']);
  writeRepoFile(repo2, 'ignored.txt', 'secret ignored\n');
  writeRepoFile(repo2, 'a.txt', 'a2\n');
  const ign = await post('/api/worktree/save', { repo: repo2, message: 'tracked and ignore' });
  assert.equal(ign.status, 200, JSON.stringify(ign.body));
  assert.deepEqual(ign.body.commit.files, [{ path: 'a.txt', status: 'M' }]);
  assert.equal(ign.body.status.clean, true);
  assert.ok(!gitSync(repo2, ['ls-files']).includes('ignored.txt'));
});

test('save: existing staged file is committed together with unstaged changes (save-all)', async () => {
  const repo = initRepo('staged');
  writeRepoFile(repo, 'a.txt', 'a1\n');
  writeRepoFile(repo, 'b.txt', 'b1\n');
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', 'base']);
  writeRepoFile(repo, 'a.txt', 'a2\n');
  writeRepoFile(repo, 'b.txt', 'b2\n');
  gitSync(repo, ['add', '--', 'b.txt']);
  const res = await post('/api/worktree/save', { repo, message: 'all changes' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created, true);
  const paths = res.body.commit.files.map((f: any) => f.path).sort();
  assert.deepEqual(paths, ['a.txt', 'b.txt']);
  assert.equal(res.body.status.clean, true);
  assert.equal(gitSync(repo, ['show', '--format=', '--name-only', 'HEAD']).trim().split(/\r?\n/).sort().join(','), 'a.txt,b.txt');
});

// ---------- identity / hook / guards ----------

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k] as string;
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('save: identity missing fails before staging (author or committer)', async () => {
  const repo = initRepo('noident', { identity: false });
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  const emptyCfg = path.join(TMP, 'empty.gitconfig');
  fs.writeFileSync(emptyCfg, '', 'utf8');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  writeRepoFile(repo, 'u.txt', 'untracked\n');
  const clearAll = {
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    GIT_CONFIG_GLOBAL: emptyCfg, GIT_CONFIG_NOSYSTEM: '1', EMAIL: undefined,
  } as Record<string, string | undefined>;
  await withEnv(clearAll, async () => {
    const res = await post('/api/worktree/save', { repo, message: 'no ident' });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.code, 'IDENTITY_MISSING');
    assert.ok(res.body.error);
    assert.match(res.body.error + ' ' + (res.body.detail || ''), /identity unknown|unable to auto-detect|empty ident/i);
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
    assert.equal(gitSync(repo, ['diff', '--cached', '--name-only']).trim(), '');
    assert.equal(gitSync(repo, ['diff', '--name-only']).trim(), 'a.txt');
    assert.ok(gitSync(repo, ['status', '--porcelain']).includes('?? u.txt'));
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'changed\n');
  });
  await withEnv({
    GIT_AUTHOR_NAME: 'Only Author', GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    GIT_CONFIG_GLOBAL: emptyCfg, GIT_CONFIG_NOSYSTEM: '1', EMAIL: undefined,
  } as Record<string, string | undefined>, async () => {
    const res = await post('/api/worktree/save', { repo, message: 'no committer' });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.code, 'IDENTITY_MISSING');
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
    assert.equal(gitSync(repo, ['diff', '--cached', '--name-only']).trim(), '');
  });
  // 环境恢复后可直接保存
  const ok = await post('/api/worktree/save', { repo, message: 'after ident fixed' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.created, true);
});

test('save: pre-commit hook failure returns 422 step=commit staged=true reason=hook and keeps index', async () => {
  const repo = initRepo('hook');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  writeRepoFile(repo, 'u.txt', 'untracked\n');
  installHook(repo, 'pre-commit', '#!/bin/sh\necho "HOOK_BLOCKED: no commit" >&2\nexit 1\n');
  try {
    const res = await post('/api/worktree/save', { repo, message: 'should fail', noVerify: true });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.equal(res.body.code, 'GIT_FAILED');
    assert.equal(res.body.step, 'commit');
    assert.equal(res.body.staged, true);
    assert.equal(res.body.reason, 'hook');
    assert.ok(String(res.body.detail).includes('HOOK_BLOCKED'), res.body.detail);
    assert.ok(String(res.body.command).includes('commit'));
    assert.match(String(res.body.error), /HOOK_BLOCKED/);
    assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '1');
    const staged = gitSync(repo, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort();
    assert.deepEqual(staged, ['a.txt', 'u.txt']);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'changed\n');
    assert.equal(new SaveMarkerStore(STATE_HOME).get(repo), null);
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), gitSync(repo, ['log', '-1', '--format=%H']).trim());
    const undo = await post('/api/worktree/undo-save', { repo, sha: gitSync(repo, ['rev-parse', 'HEAD']).trim() });
    assert.equal(undo.status, 409);
    assert.equal(undo.body.code, 'UNDO_NOT_SAVE');
  } finally {
    removeHooks(repo);
  }
  const retry = await post('/api/worktree/save', { repo, message: 'after hook fix' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.created, true);
  assert.equal(retry.body.commit.subject, 'after hook fix');
  assert.equal(retry.body.status.clean, true);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
});

test('save: merge conflict and in-progress operation are rejected without side effects', async () => {
  const repo = initRepo('conflict');
  commitFile(repo, 'shared.txt', 'base\n', 'base');
  gitSync(repo, ['switch', '-c', 'side']);
  commitFile(repo, 'shared.txt', 'theirs\n', 'theirs');
  gitSync(repo, ['switch', 'main']);
  commitFile(repo, 'shared.txt', 'ours\n', 'ours');
  const mainHead = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  try { gitSync(repo, ['merge', 'side']); } catch { /* 预期冲突 */ }
  const op = await post('/api/worktree/save', { repo, message: 'during merge' });
  assert.equal(op.status, 409, JSON.stringify(op.body));
  assert.equal(op.body.code, 'OPERATION_IN_PROGRESS');
  assert.equal(op.body.operation, 'merge');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), mainHead);
  const undoOp = await post('/api/worktree/undo-save', { repo, sha: mainHead });
  assert.equal(undoOp.status, 409);
  assert.equal(undoOp.body.code, 'OPERATION_IN_PROGRESS');
  // 去掉 MERGE_HEAD 但保留未合并索引项 → 无 operation、仅有冲突文件
  fs.rmSync(path.join(repo, '.git', 'MERGE_HEAD'), { force: true });
  const conflict = await post('/api/worktree/save', { repo, message: 'conflicted only' });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, 'REPO_CONFLICTED');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), mainHead);
  assert.ok(gitSync(repo, ['ls-files', '-u']).includes('shared.txt'));
});

// ---------- root / detached / push ----------

test('save: empty repo root commit, root undo unavailable and UNDO_ROOT_COMMIT', async () => {
  const repo = initRepo('root');
  const empty = await post('/api/worktree/save', { repo });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.created, false);
  assert.equal(empty.body.commit, null);
  writeRepoFile(repo, 'a.txt', 'hello\n');
  const res = await post('/api/worktree/save', { repo, message: 'root save' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created, true);
  assert.equal(res.body.commit.headBefore, null);
  assert.equal(res.body.commit.branch, 'main');
  assert.deepEqual(res.body.commit.files, [{ path: 'a.txt', status: 'A' }]);
  assert.deepEqual(res.body.commit.undo, { available: false, reason: 'root' });
  assert.equal(res.body.status.clean, true);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), res.body.commit.sha);
  const undo = await post('/api/worktree/undo-save', { repo, sha: res.body.commit.sha });
  assert.equal(undo.status, 409, JSON.stringify(undo.body));
  assert.equal(undo.body.code, 'UNDO_ROOT_COMMIT');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), res.body.commit.sha);
  const store = new SaveMarkerStore(STATE_HOME);
  assert.equal(store.get(repo)?.sha, res.body.commit.sha);
});

test('save: detached HEAD allowed, push skipped DETACHED_HEAD, undo unavailable', async () => {
  const repo = initRepo('detached');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  gitSync(repo, ['checkout', '--detach']);
  writeRepoFile(repo, 'a.txt', 'detached change\n');
  const res = await post('/api/worktree/save', { repo, message: 'detached save', push: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created, true);
  assert.equal(res.body.commit.branch, null);
  assert.equal(res.body.commit.headBefore, base);
  assert.deepEqual(res.body.commit.undo, { available: false, reason: 'detached' });
  assert.equal(res.body.push.attempted, false);
  assert.equal(res.body.push.ok, false);
  assert.equal(res.body.push.skipped, 'DETACHED_HEAD');
  assert.equal(res.body.status.clean, true);
  const undo = await post('/api/worktree/undo-save', { repo, sha: res.body.commit.sha });
  assert.equal(undo.status, 409);
  assert.equal(undo.body.code, 'DETACHED_HEAD');
});

test('save + push success: sets upstream, returns push.output, marks pushed, undo guarded', async () => {
  const remote = initBare('push-ok');
  const repo = initRepo('push-ok');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  gitSync(repo, ['remote', 'add', 'origin', remoteUrl(remote)]);
  gitSync(repo, ['push', '-u', 'origin', 'main']);
  writeRepoFile(repo, 'a.txt', 'changed\n');
  const res = await post('/api/worktree/save', { repo, message: 'push me', push: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.created, true);
  assert.equal(res.body.push.attempted, true);
  assert.equal(res.body.push.ok, true);
  assert.equal(res.body.push.remote, 'origin');
  assert.equal(res.body.push.branch, 'main');
  assert.equal(typeof res.body.push.output, 'string');
  assert.deepEqual(res.body.commit.undo, { available: false, reason: 'pushed' });
  assert.equal(res.body.status.clean, true);
  assert.equal(res.body.status.repo.ahead, 0);
  assert.equal(res.body.status.repo.behind, 0);
  assert.equal(res.body.status.repo.upstream, 'origin/main');
  assert.equal(gitSync(remote, ['rev-parse', 'refs/heads/main']).trim(), res.body.commit.sha);
  assert.equal(gitSync(repo, ['rev-parse', '--abbrev-ref', '@{u}']).trim(), 'origin/main');
  const store = new SaveMarkerStore(STATE_HOME);
  assert.equal(store.get(repo)?.pushed, true);
  const blocked = await post('/api/worktree/undo-save', { repo, sha: res.body.commit.sha });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'UNDO_PUSHED');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), res.body.commit.sha);
  const forced = await post('/api/worktree/undo-save', { repo, sha: res.body.commit.sha, allowPushed: true });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  assert.equal(forced.body.ok, true);
  assert.equal(forced.body.undoneSha, res.body.commit.sha);
  assert.equal(forced.body.head, base);
  assert.equal(forced.body.subject, 'push me');
  assert.equal(forced.body.status.counts.staged, 1);
  assert.equal(store.get(repo), null);
  // 远端不被撤销
  assert.equal(gitSync(remote, ['rev-parse', 'refs/heads/main']).trim(), res.body.commit.sha);
});

test('save (clean) + push true pushes existing commit and marks it pushed', async () => {
  const remote = initBare('clean-push');
  const repo = initRepo('clean-push');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  gitSync(repo, ['remote', 'add', 'origin', remoteUrl(remote)]);
  gitSync(repo, ['push', '-u', 'origin', 'main']);
  writeRepoFile(repo, 'a.txt', 'local only\n');
  const local = await post('/api/worktree/save', { repo, message: 'local first' });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.created, true);
  assert.equal(local.body.commit.undo.available, true);
  assert.equal(local.body.status.repo.ahead, 1);
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo)?.pushed, false);
  const pushed = await post('/api/worktree/save', { repo, push: true });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.equal(pushed.body.ok, true);
  assert.equal(pushed.body.created, false);
  assert.equal(pushed.body.commit, null);
  assert.equal(pushed.body.push.attempted, true);
  assert.equal(pushed.body.push.ok, true);
  assert.equal(pushed.body.status.clean, true);
  assert.equal(pushed.body.status.repo.ahead, 0);
  assert.equal(gitSync(remote, ['rev-parse', 'refs/heads/main']).trim(), local.body.commit.sha);
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo)?.pushed, true);
  const undo = await post('/api/worktree/undo-save', { repo, sha: local.body.commit.sha });
  assert.equal(undo.status, 409, JSON.stringify(undo.body));
  assert.equal(undo.body.code, 'UNDO_PUSHED');
});

test('save + push network failure: 200 partial success, commit kept, credentials redacted', async () => {
  const repo = initRepo('push-net');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  gitSync(repo, ['remote', 'add', 'origin', 'http://secret-user:secret-token@127.0.0.1:1/repo.git']);
  writeRepoFile(repo, 'a.txt', 'changed\n');
  const res = await post('/api/worktree/save', { repo, message: 'local keep', push: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.created, true);
  assert.ok(res.body.commit);
  assert.equal(res.body.push.attempted, true);
  assert.equal(res.body.push.ok, false);
  assert.ok(['PUSH_NETWORK', 'PUSH_FAILED'].includes(res.body.push.code), JSON.stringify(res.body.push));
  assert.ok(typeof res.body.push.detail === 'string' && res.body.push.detail.length > 0);
  assert.equal(res.body.push.output, res.body.push.detail);
  assert.equal(typeof res.body.push.message, 'string');
  const pushJson = JSON.stringify(res.body.push);
  assert.ok(!pushJson.includes('secret-token'), pushJson);
  assert.ok(!pushJson.includes('secret-user'), pushJson);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), res.body.commit.sha);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
  assert.equal(res.body.status.clean, true);
  assert.equal(res.body.commit.undo.available, true);
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo)?.pushed, false);
});

test('save + push auth failure from local 401 server -> PUSH_AUTH_FAILED', async () => {
  const authServer = http.createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="atlas-test"' });
    res.end('unauthorized');
  });
  await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (authServer.address() as { port: number }).port;
  try {
    const repo = initRepo('push-auth');
    commitFile(repo, 'a.txt', 'base\n', 'base');
    gitSync(repo, ['remote', 'add', 'origin', `http://user:secret-token@127.0.0.1:${port}/repo.git`]);
    writeRepoFile(repo, 'a.txt', 'changed\n');
    const res = await post('/api/worktree/save', { repo, message: 'auth fail', push: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.created, true);
    assert.equal(res.body.push.attempted, true);
    assert.equal(res.body.push.ok, false);
    assert.equal(res.body.push.code, 'PUSH_AUTH_FAILED', JSON.stringify(res.body.push));
    const pushJson = JSON.stringify(res.body.push);
    assert.ok(!pushJson.includes('secret-token'), pushJson);
    assert.equal(res.body.commit.undo.available, true);
  } finally {
    await new Promise<void>((resolve) => authServer.close(() => resolve()));
  }
});

test('save + push rejected (non-fast-forward) -> PUSH_REJECTED; behind -> skipped BEHIND', async () => {
  const remote = initBare('reject');
  const url = remoteUrl(remote);
  const repoA = initRepo('reject-a');
  commitFile(repoA, 'a.txt', 'base\n', 'base');
  gitSync(repoA, ['remote', 'add', 'origin', url]);
  gitSync(repoA, ['push', '-u', 'origin', 'main']);
  const cloneB = path.join(mkDir('clone-b'), 'repo');
  gitSync(TMP, ['clone', url, cloneB]);
  gitSync(cloneB, ['config', 'user.name', 'Other Dev']);
  gitSync(cloneB, ['config', 'user.email', 'other@example.com']);
  gitSync(cloneB, ['config', 'commit.gpgsign', 'false']);
  gitSync(cloneB, ['config', 'core.autocrlf', 'false']);
  const otherSha = commitFile(cloneB, 'b.txt', 'other\n', 'other work');
  gitSync(cloneB, ['push', 'origin', 'main']);

  writeRepoFile(repoA, 'a.txt', 'local change\n');
  const rejected = await post('/api/worktree/save', { repo: repoA, message: 'rejected push', push: true });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.created, true);
  assert.equal(rejected.body.push.attempted, true);
  assert.equal(rejected.body.push.ok, false);
  assert.equal(rejected.body.push.code, 'PUSH_REJECTED', JSON.stringify(rejected.body.push));
  assert.ok(String(rejected.body.push.detail).length > 0);
  assert.equal(rejected.body.commit.undo.available, true);
  assert.equal(gitSync(remote, ['rev-parse', 'refs/heads/main']).trim(), otherSha);
  assert.equal(gitSync(repoA, ['rev-parse', 'HEAD']).trim(), rejected.body.commit.sha);

  gitSync(repoA, ['fetch', 'origin']);
  writeRepoFile(repoA, 'a.txt', 'another local change\n');
  const behind = await post('/api/worktree/save', { repo: repoA, message: 'behind save', push: true });
  assert.equal(behind.status, 200, JSON.stringify(behind.body));
  assert.equal(behind.body.created, true);
  assert.equal(behind.body.push.attempted, false);
  assert.equal(behind.body.push.ok, false);
  assert.equal(behind.body.push.skipped, 'BEHIND');
  assert.equal(behind.body.commit.undo.available, true);
  // 不自动 pull/merge/force：远程仍是 B 的提交
  assert.equal(gitSync(remote, ['rev-parse', 'refs/heads/main']).trim(), otherSha);
  assert.equal(behind.body.status.repo.behind, 1);
});

test('save: push skip NO_REMOTE / AMBIGUOUS_REMOTE, explicit remote choice, remote validation', async () => {
  const noRemote = initRepo('no-remote');
  commitFile(noRemote, 'a.txt', 'base\n', 'base');
  writeRepoFile(noRemote, 'a.txt', 'changed\n');
  const nr = await post('/api/worktree/save', { repo: noRemote, message: 'no remote', push: true });
  assert.equal(nr.status, 200, JSON.stringify(nr.body));
  assert.equal(nr.body.created, true);
  assert.deepEqual([nr.body.push.attempted, nr.body.push.ok, nr.body.push.skipped], [false, false, 'NO_REMOTE']);

  const multi = initRepo('multi-remote');
  commitFile(multi, 'a.txt', 'base\n', 'base');
  const remoteFoo = initBare('foo');
  const remoteBar = initBare('bar');
  gitSync(multi, ['remote', 'add', 'foo', remoteUrl(remoteFoo)]);
  gitSync(multi, ['remote', 'add', 'bar', remoteUrl(remoteBar)]);
  writeRepoFile(multi, 'a.txt', 'ambiguous\n');
  const amb = await post('/api/worktree/save', { repo: multi, message: 'ambiguous', push: true });
  assert.equal(amb.status, 200, JSON.stringify(amb.body));
  assert.equal(amb.body.created, true);
  assert.equal(amb.body.push.attempted, false);
  assert.equal(amb.body.push.skipped, 'AMBIGUOUS_REMOTE');
  assert.equal(amb.body.push.branch, 'main');
  assert.equal(gitSync(remoteFoo, ['for-each-ref', '--format=%(refname)']).trim(), '');

  writeRepoFile(multi, 'a.txt', 'explicit\n');
  const explicit = await post('/api/worktree/save', { repo: multi, message: 'explicit remote', push: true, remote: 'bar' });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.equal(explicit.body.created, true);
  assert.equal(explicit.body.push.attempted, true);
  assert.equal(explicit.body.push.ok, true);
  assert.equal(explicit.body.push.remote, 'bar');
  assert.equal(explicit.body.push.branch, 'main');
  assert.equal(gitSync(remoteBar, ['rev-parse', 'refs/heads/main']).trim(), explicit.body.commit.sha);
  assert.equal(explicit.body.status.repo.upstream, 'bar/main');

  const invalid = initRepo('invalid-remote');
  const head = commitFile(invalid, 'a.txt', 'base\n', 'base');
  writeRepoFile(invalid, 'a.txt', 'changed\n');
  for (const remote of ['', '   ', 123, '-evil', 'nope']) {
    const res = await post('/api/worktree/save', { repo: invalid, message: 'bad remote', remote });
    assert.equal(res.status, 400, JSON.stringify({ remote, body: res.body }));
    assert.equal(res.body.code, 'BAD_REQUEST');
  }
  assert.equal(gitSync(invalid, ['rev-parse', 'HEAD']).trim(), head);
  assert.equal(gitSync(invalid, ['diff', '--cached', '--name-only']).trim(), '');
  assert.equal(gitSync(invalid, ['diff', '--name-only']).trim(), 'a.txt');
});

// ---------- undo-save ----------

test('undo-save: soft reset keeps worktree and staged changes; marker cleared; re-save works', async () => {
  const repo = initRepo('undo-ok');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  writeRepoFile(repo, 'u.txt', 'untracked\n');
  const saved = await post('/api/worktree/save', { repo, message: 'save one' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const sha = saved.body.commit.sha;
  const undo = await post('/api/worktree/undo-save', { repo, sha });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(undo.body.ok, true);
  assert.equal(undo.body.undoneSha, sha);
  assert.equal(undo.body.head, base);
  assert.equal(undo.body.subject, 'save one');
  assert.equal(undo.body.status.counts.staged, 2);
  assert.equal(undo.body.status.counts.unstaged, 0);
  assert.equal(undo.body.status.counts.untracked, 0);
  assert.equal(undo.body.status.repo.headSha, base);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
  assert.deepEqual(gitSync(repo, ['diff', '--cached', '--name-only']).trim().split(/\r?\n/).sort(), ['a.txt', 'u.txt']);
  assert.equal(gitSync(repo, ['diff', '--name-only']).trim(), '');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'changed\n');
  assert.equal(fs.readFileSync(path.join(repo, 'u.txt'), 'utf8'), 'untracked\n');
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo), null);
  const again = await post('/api/worktree/undo-save', { repo, sha });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, 'UNDO_NOT_SAVE');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
  const resaved = await post('/api/worktree/save', { repo, message: 'save again' });
  assert.equal(resaved.status, 200, JSON.stringify(resaved.body));
  assert.equal(resaved.body.created, true);
  assert.notEqual(resaved.body.commit.sha, sha);
  assert.equal(resaved.body.commit.headBefore, base);
  const files: Record<string, string> = {};
  for (const f of resaved.body.commit.files) files[f.path] = f.status;
  assert.deepEqual(files, { 'a.txt': 'M', 'u.txt': 'A' });
});

test('undo-save: validation (400) and unregistered repo', async () => {
  const repo = initRepo('undo-validate');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  const cases: Array<Record<string, unknown>> = [
    { repo },
    { repo, sha: '' },
    { repo, sha: 'abc' },
    { repo, sha: '-evil' },
    { repo, sha: ' ' + base },
    { repo, sha: base + ' ' },
    { repo, sha: base + '\n' },
  ];
  for (const body of cases) {
    const res = await post('/api/worktree/undo-save', body);
    assert.equal(res.status, 400, JSON.stringify({ body, res: res.body }));
    assert.equal(res.body.code, 'BAD_REQUEST');
  }
  const unregistered = mkDir('unregistered');
  const unreg = await post('/api/worktree/undo-save', { repo: unregistered, sha: base });
  assert.equal(unreg.status, 400, JSON.stringify(unreg.body));
  assert.equal(unreg.body.code, 'REPO_NOT_OPEN');
  const unregSave = await post('/api/worktree/save', { repo: unregistered });
  assert.equal(unregSave.status, 400);
  assert.equal(unregSave.body.code, 'REPO_NOT_OPEN');
  const ok = await post('/api/worktree/undo-save', { repo, sha: 'f'.repeat(40) });
  assert.equal(ok.status, 409, JSON.stringify(ok.body));
  assert.equal(ok.body.code, 'UNDO_NOT_SAVE');
});

test('undo-save: guards UNDO_NOT_SAVE, HEAD_MOVED, old save, UNDO_MERGE_COMMIT, UNDO_PUSHED', async () => {
  const store = new SaveMarkerStore(STATE_HOME);
  // 无标记（手工提交）
  const repo = initRepo('undo-guards');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  const manualHead = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  const noMarker = await post('/api/worktree/undo-save', { repo, sha: manualHead });
  assert.equal(noMarker.status, 409, JSON.stringify(noMarker.body));
  assert.equal(noMarker.body.code, 'UNDO_NOT_SAVE');
  // 保存 A 后外部提交 B：A -> HEAD_MOVED，B -> UNDO_NOT_SAVE
  writeRepoFile(repo, 'a.txt', 'save a\n');
  const saveA = await post('/api/worktree/save', { repo, message: 'save A' });
  assert.equal(saveA.status, 200);
  const shaA = saveA.body.commit.sha;
  const shaB = commitFile(repo, 'b.txt', 'external\n', 'external commit');
  const moved = await post('/api/worktree/undo-save', { repo, sha: shaA });
  assert.equal(moved.status, 409, JSON.stringify(moved.body));
  assert.equal(moved.body.code, 'HEAD_MOVED');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), shaB);
  const notSave = await post('/api/worktree/undo-save', { repo, sha: shaB });
  assert.equal(notSave.status, 409, JSON.stringify(notSave.body));
  assert.equal(notSave.body.code, 'UNDO_NOT_SAVE');

  // 更早的保存不算最后一次保存
  const repoOld = initRepo('undo-old');
  commitFile(repoOld, 'a.txt', 'base\n', 'base');
  writeRepoFile(repoOld, 'a.txt', 'one\n');
  const s1 = await post('/api/worktree/save', { repo: repoOld, message: 'save 1' });
  writeRepoFile(repoOld, 'a.txt', 'two\n');
  const s2 = await post('/api/worktree/save', { repo: repoOld, message: 'save 2' });
  const old = await post('/api/worktree/undo-save', { repo: repoOld, sha: s1.body.commit.sha });
  assert.equal(old.status, 409, JSON.stringify(old.body));
  assert.equal(old.body.code, 'UNDO_NOT_SAVE');
  assert.equal(gitSync(repoOld, ['rev-parse', 'HEAD']).trim(), s2.body.commit.sha);

  // merge 提交（手工写入标记，验证 UNDO_MERGE_COMMIT）
  const repoMerge = initRepo('undo-merge');
  commitFile(repoMerge, 'base.txt', 'base\n', 'base');
  gitSync(repoMerge, ['switch', '-c', 'side']);
  commitFile(repoMerge, 'side.txt', 'side\n', 'side');
  gitSync(repoMerge, ['switch', 'main']);
  commitFile(repoMerge, 'main.txt', 'main\n', 'main');
  gitSync(repoMerge, ['merge', '--no-ff', '--no-edit', 'side']);
  const mergeSha = gitSync(repoMerge, ['rev-parse', 'HEAD']).trim();
  const now = Date.now();
  store.set(repoMerge, { sha: mergeSha, subject: 'merge commit', createdAt: now, at: now, branch: 'main', pushed: false });
  const mergeUndo = await post('/api/worktree/undo-save', { repo: repoMerge, sha: mergeSha });
  assert.equal(mergeUndo.status, 409, JSON.stringify(mergeUndo.body));
  assert.equal(mergeUndo.body.code, 'UNDO_MERGE_COMMIT');
  assert.equal(gitSync(repoMerge, ['rev-parse', 'HEAD']).trim(), mergeSha);
  store.clear(repoMerge);

  // 已推送标记 -> UNDO_PUSHED；allowPushed:true 放行
  const repoPushed = initRepo('undo-pushed');
  const basePushed = commitFile(repoPushed, 'a.txt', 'base\n', 'base');
  writeRepoFile(repoPushed, 'a.txt', 'local\n');
  const sp = await post('/api/worktree/save', { repo: repoPushed, message: 'save pushed flag' });
  const shaP = sp.body.commit.sha;
  const marker = store.get(repoPushed)!;
  store.set(repoPushed, { ...marker, pushed: true });
  const blocked = await post('/api/worktree/undo-save', { repo: repoPushed, sha: shaP });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'UNDO_PUSHED');
  assert.equal(gitSync(repoPushed, ['rev-parse', 'HEAD']).trim(), shaP);
  const allowed = await post('/api/worktree/undo-save', { repo: repoPushed, sha: shaP, allowPushed: true });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.head, basePushed);
  assert.equal(store.get(repoPushed), null);
});

test('undo-save: reset failure returns 422 GIT_FAILED and keeps marker; retry succeeds', async () => {
  const repo = initRepo('undo-fail');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  const saved = await post('/api/worktree/save', { repo, message: 'will undo' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const sha = saved.body.commit.sha;
  const lockFile = path.join(repo, '.git', 'refs', 'heads', 'main.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '', 'utf8');
  try {
    const failed = await post('/api/worktree/undo-save', { repo, sha });
    assert.equal(failed.status, 422, JSON.stringify(failed.body));
    assert.equal(failed.body.code, 'GIT_FAILED');
    assert.ok(String(failed.body.detail).length > 0);
    assert.ok(String(failed.body.command).includes('reset'));
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), sha);
    assert.equal(new SaveMarkerStore(STATE_HOME).get(repo)?.sha, sha);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  const retried = await post('/api/worktree/undo-save', { repo, sha });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.head, base);
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo), null);
});

test('undo-save: different branch returns 409 BRANCH_CHANGED and keeps HEAD/marker', async () => {
  const repo = initRepo('undo-branch');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'saved on main\n');
  const saved = await post('/api/worktree/save', { repo, message: 'main save' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const sha = saved.body.commit.sha;
  assert.equal(saved.body.commit.branch, 'main');
  gitSync(repo, ['switch', '-c', 'other']);
  const res = await post('/api/worktree/undo-save', { repo, sha });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, 'BRANCH_CHANGED');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), sha);
  assert.equal(gitSync(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'other');
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo)?.sha, sha);
  // 切回原分支后仍可撤销，历史与工作区恢复
  gitSync(repo, ['switch', 'main']);
  const ok = await post('/api/worktree/undo-save', { repo, sha });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.head, base);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'saved on main\n');
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repo), null);
});

// ---------- locking / concurrency ----------

test('withRepoLock: per-repo isolation, FIFO queue and REPO_BUSY timeout', async () => {
  const keyA = path.join(TMP, 'lock-a');
  const keyB = path.join(TMP, 'lock-b');
  let releaseA!: () => void;
  const holdA = withRepoLock(keyA, () => new Promise<void>((resolve) => { releaseA = resolve; }), 1000);
  await sleep(20);
  const other = await withRepoLock(keyB, async () => 'b-ok', 80);
  assert.equal(other, 'b-ok');
  await assert.rejects(
    () => withRepoLock(keyA, async () => 'never', 80),
    (e: any) => e instanceof HttpError && e.status === 409 && e.code === 'REPO_BUSY',
  );
  // 超时的节点不堵死后续队列
  const queued = withRepoLock(keyA, async () => 'after-a', 500);
  releaseA();
  await holdA;
  assert.equal(await queued, 'after-a');
  assert.equal(await withRepoLock(keyA, async () => 'free', 80), 'free');
});

test('save: lock timeout -> 409 REPO_BUSY while slow hook runs; queued save sees clean tree', async () => {
  const repo = initRepo('busy');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  installHook(repo, 'pre-commit', '#!/bin/sh\nsleep 2\nexit 0\n');
  const prev = process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS;
  let pA: Promise<{ status: number; body: any }> | null = null;
  try {
    process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS = '300';
    pA = post('/api/worktree/save', { repo, message: 'slow A' });
    await sleep(700);
    const t0 = Date.now();
    const b = await post('/api/worktree/save', { repo, message: 'fast B' });
    const elapsed = Date.now() - t0;
    assert.equal(b.status, 409, JSON.stringify(b.body));
    assert.equal(b.body.code, 'REPO_BUSY');
    assert.ok(elapsed >= 150 && elapsed < 2000, `REPO_BUSY elapsed=${elapsed}ms`);
    process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS = '15000';
    const pC = post('/api/worktree/save', { repo, message: 'queued C' });
    const a = await pA;
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.created, true);
    assert.equal(a.body.commit.subject, 'slow A');
    const c = await pC;
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.created, false);
    assert.equal(c.body.commit, null);
    assert.equal(c.body.status.clean, true);
    assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
  } finally {
    if (pA) { try { await pA; } catch { /* ignore */ } }
    if (prev === undefined) delete process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS;
    else process.env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS = prev;
    removeHooks(repo);
  }
});

test('save: two concurrent requests -> exactly one commit (one created:true, one created:false)', async () => {
  const repo = initRepo('race');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  writeRepoFile(repo, 'u.txt', 'new\n');
  const [r1, r2] = await Promise.all([
    post('/api/worktree/save', { repo, message: 'race one' }),
    post('/api/worktree/save', { repo, message: 'race two' }),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const created = [r1.body, r2.body].filter((b) => b.created);
  const skipped = [r1.body, r2.body].filter((b) => !b.created);
  assert.equal(created.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].commit, null);
  assert.equal(skipped[0].status.clean, true);
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), created[0].commit.sha);
});

// ---------- marker store / body validation ----------

test('markers: per-repo isolation, path variants, persistence, corrupt/invalid tolerance', async () => {
  const repoA = initRepo('marker-a');
  commitFile(repoA, 'a.txt', 'base\n', 'base');
  const repoB = initRepo('marker-b');
  commitFile(repoB, 'b.txt', 'base\n', 'base');
  writeRepoFile(repoA, 'a.txt', 'a changed\n');
  writeRepoFile(repoB, 'b.txt', 'b changed\n');
  const saveA = await post('/api/worktree/save', { repo: repoA, message: 'marker A' });
  const saveB = await post('/api/worktree/save', { repo: repoB, message: 'marker B' });
  assert.equal(saveA.status, 200, JSON.stringify(saveA.body));
  assert.equal(saveB.status, 200, JSON.stringify(saveB.body));
  const markerFile = path.join(STATE_HOME, 'save-markers.json');
  const raw = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(raw.version, 1);
  const keyA = repoA.toLowerCase();
  const keyB = repoB.toLowerCase();
  assert.equal(raw.markers[keyA].sha, saveA.body.commit.sha);
  assert.equal(raw.markers[keyB].sha, saveB.body.commit.sha);
  assert.equal(raw.markers[keyA].subject, 'marker A');
  assert.equal(typeof raw.markers[keyA].createdAt, 'number');
  assert.equal(raw.markers[keyA].at, raw.markers[keyA].createdAt);
  assert.equal(raw.markers[keyA].branch, 'main');
  assert.equal(raw.markers[keyA].pushed, false);
  // 新实例从磁盘读取
  const fresh = new SaveMarkerStore(STATE_HOME);
  assert.equal(fresh.get(repoA)?.sha, saveA.body.commit.sha);
  assert.equal(fresh.get(repoB)?.sha, saveB.body.commit.sha);
  // 路径分隔符变体仍命中同一标记；B 的保存不影响 A
  const variantA = repoA.replace(/\\/g, '/');
  const undoA = await post('/api/worktree/undo-save', { repo: variantA, sha: saveA.body.commit.sha });
  assert.equal(undoA.status, 200, JSON.stringify(undoA.body));
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repoB)?.sha, saveB.body.commit.sha);
  const undoB = await post('/api/worktree/undo-save', { repo: repoB, sha: saveB.body.commit.sha });
  assert.equal(undoB.status, 200, JSON.stringify(undoB.body));
  // 标记文件损坏 -> 无标记，undo 安全拒绝
  const repoC = initRepo('marker-c');
  commitFile(repoC, 'c.txt', 'base\n', 'base');
  writeRepoFile(repoC, 'c.txt', 'c changed\n');
  const saveC = await post('/api/worktree/save', { repo: repoC, message: 'marker C' });
  assert.equal(saveC.status, 200, JSON.stringify(saveC.body));
  fs.writeFileSync(markerFile, '{not valid json', 'utf8');
  assert.equal(new SaveMarkerStore(STATE_HOME).get(repoC), null);
  const undoCorrupt = await post('/api/worktree/undo-save', { repo: repoC, sha: saveC.body.commit.sha });
  assert.equal(undoCorrupt.status, 409, JSON.stringify(undoCorrupt.body));
  assert.equal(undoCorrupt.body.code, 'UNDO_NOT_SAVE');
  // 单条不合法丢弃；仅含 at 的旧版形状可读
  const onlyAt = { version: 1, markers: { [repoC.toLowerCase()]: { sha: saveC.body.commit.sha, subject: 'legacy', at: 123, branch: 'main', pushed: false }, 'bad-key': { sha: 123 } } };
  fs.writeFileSync(markerFile, JSON.stringify(onlyAt), 'utf8');
  const legacy = new SaveMarkerStore(STATE_HOME).get(repoC);
  assert.equal(legacy?.createdAt, 123);
  assert.equal(legacy?.subject, 'legacy');
  // 损坏后可正常继续保存并写回合法文件
  writeRepoFile(repoC, 'c.txt', 'c again\n');
  const next = await post('/api/worktree/save', { repo: repoC, message: 'after corrupt' });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(next.body.created, true);
  const parsed = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.markers[repoC.toLowerCase()].sha, next.body.commit.sha);
});

test('routes: body validation, non-object bodies, unknown fields ignored', async () => {
  const repo = initRepo('routes');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'changed\n');
  const missing = await post('/api/worktree/save', {});
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'BAD_REQUEST');
  const badType = await post('/api/worktree/save', { repo: 123 });
  assert.equal(badType.status, 400);
  assert.equal(badType.body.code, 'BAD_REQUEST');
  // express.json strict 模式拒绝顶层 null/数组（同 server/index.ts 的 BAD_JSON）
  const nullBody = await post('/api/worktree/save', null);
  assert.equal(nullBody.status, 400);
  assert.equal(nullBody.body.code, 'BAD_JSON');
  const arrayBody = await post('/api/worktree/save', [{ repo }] as any);
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.body.code, 'BAD_REQUEST');
  const emptyBodyRes = await fetch(`${baseUrl}/api/worktree/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '' });
  assert.equal(emptyBodyRes.status, 400);
  assert.equal(((await emptyBodyRes.json()) as any).code, 'BAD_REQUEST');
  const textRes = await fetch(`${baseUrl}/api/worktree/save`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ repo }) });
  assert.equal(textRes.status, 400);
  assert.equal(((await textRes.json()) as any).code, 'BAD_REQUEST');
  // 未知字段不生效：get-save 不 amend/noVerify/signoff
  const res = await post('/api/worktree/save', { repo, message: 'normal save', paths: ['a.txt'], noVerify: true, amend: true, signoff: true, allowEmpty: true, setUpstream: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.created, true);
  assert.equal(res.body.commit.subject, 'normal save');
  assert.equal(gitSync(repo, ['rev-list', '--count', 'HEAD']).trim(), '2');
  assert.ok(!gitSync(repo, ['log', '-1', '--format=%B']).includes('Signed-off-by'));
});
