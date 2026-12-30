import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// 隔离：必须在加载任何 server 模块之前设置 GIT_ATLAS_HOME。
const HOME_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-actions-home-'));
process.env.GIT_ATLAS_HOME = path.join(HOME_ROOT, 'state');
const { rememberRepo, forgetRepo } = await import('../server/git/repo.ts');
const { registerActionRoutes } = await import('../server/routes/actions.ts');
const { HttpError } = await import('../server/errors.ts');
const { runAction, undoLast, getOplog, clearOplog } = await import('../server/git/actions.ts');
const { actorState } = await import('../server/git/actor.ts');
const hist = await import('../server/git/history.ts');
const li = await import('../server/git/log-index.ts');

const tempDirs: string[] = [];
const registered: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `git-atlas-actions-test-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function registerRepo(dir: string): string { rememberRepo(dir); registered.push(dir); return dir; }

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
function writeFile(repo: string, rel: string, content: string): void {
  const abs = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}
function readFile(repo: string, rel: string): string {
  return fs.readFileSync(path.join(repo, ...rel.split('/')), 'utf8');
}
function commitFile(repo: string, rel: string, content: string, msg: string): string {
  writeFile(repo, rel, content);
  gitSync(repo, ['add', '--', rel]);
  gitSync(repo, ['commit', '-m', msg]);
  return head(repo);
}
function head(repo: string): string { return gitSync(repo, ['rev-parse', 'HEAD']).trim(); }
function branch(repo: string): string { return gitSync(repo, ['symbolic-ref', '--short', 'HEAD']).trim(); }
function porcelain(repo: string): string { return gitSync(repo, ['status', '--porcelain']); }
function rejectsCode(p: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(p, (err: any) => { assert.equal(err?.code, code); return true; });
}

after(() => {
  for (const r of registered) { try { forgetRepo(r); } catch { /* ignore */ } }
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(HOME_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('actions: idempotency, preconditions, oplog and HTTP endpoints', async () => {
  const repo = initRepo('idem');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeFile(repo, 'a.txt', 'changed\n');
  const v0 = actorState(repo).version;
  const req1 = { paths: ['a.txt'], clientRequestId: 'req-stage-1', source: 'test', expectedHead: head(repo), expectedBranch: 'main', expectedVersion: v0 };
  const first = await runAction(repo, 'stage', req1);
  const second = await runAction(repo, 'stage', req1);
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  const log1 = getOplog(repo);
  assert.equal(log1.entries.filter((e) => e.action === 'stage').length, 1, 'idempotent replay must not append a second oplog entry');
  assert.equal(log1.entries[0].undoable, true);
  assert.equal(log1.entries[0].inverse?.kind, 'restore-index');
  assert.equal(log1.lastUndoableId, log1.entries[0].id);
  // 同一个请求编号带不同参数 → 409 IDEMPOTENCY_CONFLICT
  await rejectsCode(runAction(repo, 'stage', { paths: ['b.txt'], clientRequestId: 'req-stage-1' }), 'IDEMPOTENCY_CONFLICT');
  // 前置校验：HEAD / branch / actor version 过期 → 409 STALE_STATE
  await rejectsCode(runAction(repo, 'stage', { paths: ['a.txt'], expectedHead: '0'.repeat(40) }), 'STALE_STATE');
  await rejectsCode(runAction(repo, 'stage', { paths: ['a.txt'], expectedBranch: 'dev' }), 'STALE_STATE');
  const vNow = actorState(repo).version;
  assert.notEqual(vNow, v0, 'write bump must change actor version');
  await rejectsCode(runAction(repo, 'stage', { paths: ['a.txt'], expectedVersion: v0 }), 'STALE_STATE');
  const okStage = await runAction(repo, 'stage', { paths: ['a.txt'], expectedVersion: actorState(repo).version });
  assert.equal(okStage.ok, true);

  // HTTP 端点（GET 元数据 / POST 执行 / GET oplog）
  const app = express();
  app.use(express.json());
  registerActionRoutes(app);
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err instanceof HttpError) { res.status(err.status).json({ error: err.message, code: (err as any).code }); return; }
    res.status(500).json({ error: String(err?.message || err) });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  try {
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const meta = await (await fetch(`${base}/api/actions?repo=${encodeURIComponent(repo)}`)).json() as any;
    assert.ok(Array.isArray(meta.actions) && meta.actions.length >= 40);
    assert.ok(meta.actions.some((a: any) => a.id === 'save' && a.undoable === true));
    const stagedResp = await fetch(`${base}/api/actions/stage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, paths: ['a.txt'], clientRequestId: 'http-1' }) });
    assert.equal(stagedResp.status, 200);
    const staleResp = await fetch(`${base}/api/actions/stage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, paths: ['a.txt'], expectedHead: '0'.repeat(40) }) });
    assert.equal(staleResp.status, 409);
    assert.equal((await staleResp.json() as any).code, 'STALE_STATE');
    const opResp = await (await fetch(`${base}/api/oplog?repo=${encodeURIComponent(repo)}`)).json() as any;
    assert.ok(opResp.entries.length >= 2);
    assert.equal(opResp.entries[0].action, 'stage');
    const undoResp = await fetch(`${base}/api/oplog/undo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo }) });
    assert.equal(undoResp.status, 200);
    const undone = await undoResp.json() as any;
    assert.equal(undone.ok, true);
    assert.equal(undone.undone.undone, true);
    const parts = await (await fetch(`${base}/api/repo/partitions?repo=${encodeURIComponent(repo)}`)).json() as any;
    assert.equal(typeof parts.version, 'string');
    assert.ok(parts.partitions && typeof parts.partitions.status === 'number');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('actions: undo stage, discard and clean restore working tree from rescue snapshot', async () => {
  const repo = initRepo('working');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeFile(repo, 'a.txt', 'staged\n');
  await runAction(repo, 'stage', { paths: ['a.txt'] });
  assert.match(porcelain(repo), /^M  a\.txt/m);
  await undoLast(repo);
  assert.match(porcelain(repo), /^ M a\.txt/m);
  // discard → 文件回到 base；撤销 → 改动恢复
  writeFile(repo, 'a.txt', 'discard-me\n');
  await runAction(repo, 'discard', { paths: ['a.txt'] });
  assert.equal(readFile(repo, 'a.txt'), 'base\n');
  await undoLast(repo);
  assert.equal(readFile(repo, 'a.txt'), 'discard-me\n');
  // clean → 未跟踪文件消失；撤销 → 文件回来
  writeFile(repo, 'notes/new.txt', 'fresh\n');
  await runAction(repo, 'clean', {});
  assert.equal(fs.existsSync(path.join(repo, 'notes', 'new.txt')), false);
  await undoLast(repo);
  assert.equal(readFile(repo, 'notes/new.txt'), 'fresh\n');
});

test('actions: undo save, undo-save and commit', async () => {
  const repo = initRepo('save');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  writeFile(repo, 'a.txt', 'changed\n');
  const saved = await runAction(repo, 'save', { message: 'save one' });
  assert.equal(saved.created, true);
  assert.notEqual(head(repo), base);
  await undoLast(repo);
  assert.equal(head(repo), base);
  assert.equal(readFile(repo, 'a.txt'), 'changed\n');
  // commit → 撤销后提交收回，改动仍在暂存区
  await runAction(repo, 'stage', { paths: ['a.txt'] });
  const committed = await runAction(repo, 'commit', { message: 'commit two' });
  assert.equal(committed.subject, 'commit two');
  await undoLast(repo);
  assert.equal(head(repo), base);
  assert.match(porcelain(repo), /^M  a\.txt/m);
  // 显式 undo-save 动作（针对 save 产生的提交）→ 再撤销 undo-save 会恢复被撤销的提交
  const saved3 = await runAction(repo, 'save', { message: 'save three' });
  assert.equal(saved3.created, true);
  const h3 = head(repo);
  const undone = await runAction(repo, 'undo-save', { sha: h3 });
  assert.notEqual(head(repo), h3);
  assert.equal(readFile(repo, 'a.txt'), 'changed\n');
  await undoLast(repo);
  assert.equal(head(repo), h3);
  assert.equal(readFile(repo, 'a.txt'), 'changed\n');
  // 已上传的保存不可撤销
  const remote = mkTemp('save-remote');
  gitSync(remote, ['init', '--bare']);
  await runAction(repo, 'remote-add', { name: 'origin', url: remote.replace(/\\/g, '/') });
  writeFile(repo, 'a.txt', 'pushed\n');
  const pushed = await runAction(repo, 'save', { message: 'save and push', push: true });
  assert.equal(pushed.created, true);
  assert.equal(pushed.push.ok, true);
  const last = getOplog(repo).entries[0];
  assert.equal(last.action, 'save');
  assert.equal(last.undoable, false, 'pushed save must not be undoable');
  await rejectsCode(undoLast(repo, { opId: last.id }), 'NOT_UNDOABLE');
});

test('actions: undo branch, tag and rename operations', async () => {
  const repo = initRepo('refs');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  // 新建并切换 → 撤销回到 main 并删除新分支
  await runAction(repo, 'branch-create', { name: 'feature', checkout: true });
  assert.equal(branch(repo), 'feature');
  await undoLast(repo);
  assert.equal(branch(repo), 'main');
  assert.equal(gitSync(repo, ['branch', '--list', 'feature']).trim(), '');
  // 切换 → 撤销回到 main
  await runAction(repo, 'branch-create', { name: 'feature' });
  await runAction(repo, 'branch-checkout', { name: 'feature' });
  assert.equal(branch(repo), 'feature');
  await undoLast(repo);
  assert.equal(branch(repo), 'main');
  // 重命名 → 撤销改回
  await runAction(repo, 'branch-rename', { oldName: 'feature', newName: 'renamed' });
  assert.equal(gitSync(repo, ['branch', '--list', 'renamed']).trim() !== '', true);
  await undoLast(repo);
  assert.equal(gitSync(repo, ['branch', '--list', 'feature']).trim() !== '', true);
  assert.equal(gitSync(repo, ['branch', '--list', 'renamed']).trim(), '');
  // 删除已合并分支 → 撤销恢复引用
  await runAction(repo, 'branch-delete', { name: 'feature' });
  assert.equal(gitSync(repo, ['branch', '--list', 'feature']).trim(), '');
  await undoLast(repo);
  assert.equal(gitSync(repo, ['branch', '--list', 'feature']).trim() !== '', true);
  // 标签新建/删除 → 撤销
  await runAction(repo, 'tag-create', { name: 'v1', message: 'release one' });
  assert.equal(gitSync(repo, ['tag', '--list', 'v1']).trim(), 'v1');
  await undoLast(repo);
  assert.equal(gitSync(repo, ['tag', '--list', 'v1']).trim(), '');
  await runAction(repo, 'tag-create', { name: 'v1', message: 'release one' });
  await runAction(repo, 'tag-delete', { name: 'v1' });
  assert.equal(gitSync(repo, ['tag', '--list', 'v1']).trim(), '');
  await undoLast(repo);
  assert.equal(gitSync(repo, ['tag', '--list', 'v1']).trim(), 'v1');
});

test('actions: undo merge conflict abort and clean merges', async () => {
  const repo = initRepo('merge');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  await runAction(repo, 'branch-create', { name: 'side', checkout: true });
  commitFile(repo, 'a.txt', 'side\n', 'side change');
  await runAction(repo, 'branch-checkout', { name: 'main' });
  writeFile(repo, 'a.txt', 'main\n');
  await runAction(repo, 'stage', { paths: ['a.txt'] });
  await runAction(repo, 'commit', { message: 'main change' });
  const mainHead = head(repo);
  const merged = await runAction(repo, 'branch-merge', { branch: 'side' });
  assert.equal(merged.conflicted, true);
  assert.equal((await actorState(repo)).version !== '', true);
  const undone = await undoLast(repo);
  assert.equal(undone.ok, true);
  assert.equal(head(repo), mainHead);
  assert.equal(readFile(repo, 'a.txt'), 'main\n');
  assert.equal(gitSync(repo, ['status', '--porcelain']).trim(), '');
  // 无冲突合并 → 撤销回到合并前
  await runAction(repo, 'branch-create', { name: 'clean', checkout: true });
  commitFile(repo, 'b.txt', 'clean\n', 'clean branch commit');
  await runAction(repo, 'branch-checkout', { name: 'main' });
  const merged2 = await runAction(repo, 'branch-merge', { branch: 'clean' });
  assert.equal(merged2.ok, true);
  const mergedHead = head(repo);
  assert.notEqual(mergedHead, mainHead);
  await undoLast(repo);
  assert.equal(head(repo), mainHead);
  assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false);
  assert.equal(gitSync(repo, ['branch', '--list', 'clean']).trim() !== '', true, 'undo merge must not delete the merged branch');
});

test('actions: undo reset, cherry-pick and revert', async () => {
  const repo = initRepo('reset');
  const c1 = commitFile(repo, 'a.txt', 'one\n', 'c1');
  commitFile(repo, 'a.txt', 'two\n', 'c2');
  const c3 = commitFile(repo, 'a.txt', 'three\n', 'c3');
  await runAction(repo, 'branch-reset', { sha: c1, mode: 'hard' });
  assert.equal(head(repo), c1);
  assert.equal(readFile(repo, 'a.txt'), 'one\n');
  await undoLast(repo);
  assert.equal(head(repo), c3);
  assert.equal(readFile(repo, 'a.txt'), 'three\n');
  // cherry-pick
  await runAction(repo, 'branch-create', { name: 'topic', checkout: true });
  const picked = commitFile(repo, 'pick.txt', 'picked\n', 'pick me');
  await runAction(repo, 'branch-checkout', { name: 'main' });
  const beforePick = head(repo);
  const cp = await runAction(repo, 'branch-cherry-pick', { sha: picked });
  assert.equal(cp.ok, true);
  assert.notEqual(head(repo), beforePick);
  await undoLast(repo);
  assert.equal(head(repo), beforePick);
  assert.equal(fs.existsSync(path.join(repo, 'pick.txt')), false);
  // revert（还原 main 上已有的 c3）
  assert.equal(readFile(repo, 'a.txt'), 'three\n');
  const rv = await runAction(repo, 'branch-revert', { sha: c3 });
  assert.equal(rv.ok, true);
  const afterRevert = head(repo);
  assert.notEqual(afterRevert, beforePick);
  assert.equal(readFile(repo, 'a.txt'), 'two\n');
  await undoLast(repo);
  assert.equal(head(repo), beforePick);
  assert.equal(readFile(repo, 'a.txt'), 'three\n');
});

test('actions: undo stash push/drop and worktree/bisect', async () => {
  const repo = initRepo('stash');
  const c1 = commitFile(repo, 'a.txt', 'one\n', 'c1');
  const c2 = commitFile(repo, 'a.txt', 'two\n', 'c2');
  const c3 = commitFile(repo, 'a.txt', 'three\n', 'c3');
  writeFile(repo, 'a.txt', 'wip\n');
  await runAction(repo, 'stash-push', { message: 'wip stash' });
  assert.equal(readFile(repo, 'a.txt'), 'three\n');
  assert.equal(gitSync(repo, ['stash', 'list']).trim() !== '', true);
  await undoLast(repo);
  assert.equal(readFile(repo, 'a.txt'), 'wip\n');
  assert.equal(gitSync(repo, ['stash', 'list']).trim(), '');
  // stash drop → 撤销找回
  await runAction(repo, 'stash-push', { message: 'second stash' });
  assert.equal(gitSync(repo, ['stash', 'list']).trim() !== '', true);
  await runAction(repo, 'stash-drop', { index: 0 });
  assert.equal(gitSync(repo, ['stash', 'list']).trim(), '');
  await undoLast(repo);
  assert.equal(gitSync(repo, ['stash', 'list']).trim() !== '', true);
  // worktree add → 撤销移除工作树与新建分支
  const wtDir = path.join(mkTemp('wt-parent'), 'linked');
  await runAction(repo, 'worktree-add', { path: wtDir, newBranch: 'wt-branch' });
  assert.equal(fs.existsSync(path.join(wtDir, 'a.txt')), true);
  await undoLast(repo);
  assert.equal(fs.existsSync(wtDir), false);
  assert.equal(gitSync(repo, ['branch', '--list', 'wt-branch']).trim(), '');
  // bisect start → 撤销结束二分
  await runAction(repo, 'bisect-start', { bad: c3, good: c1 });
  assert.equal(fs.existsSync(path.join(repo, '.git', 'BISECT_LOG')), true);
  await undoLast(repo);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'BISECT_LOG')), false);
  assert.equal(head(repo), c3);
});

test('actions: oplog redacts credentials and persists entries in order', async () => {
  const repo = initRepo('oplog');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  clearOplog(repo);
  await runAction(repo, 'remote-add', { name: 'origin', url: 'https://alice:supersecretpw@example.com/repo.git' });
  const fileText = fs.readFileSync(path.join(process.env.GIT_ATLAS_HOME!, 'op-log.jsonl'), 'utf8');
  assert.equal(/supersecretpw/.test(fileText), false, 'credentials must not be persisted in plain text in oplog');
  const log = getOplog(repo);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].action, 'remote-add');
  assert.equal(typeof log.entries[0].before.head, 'string');
  assert.equal(log.entries[0].undoable, false);
  // 后续操作按最新在前返回
  await runAction(repo, 'tag-create', { name: 'v2', message: 'two' });
  const log2 = getOplog(repo);
  assert.deepEqual(log2.entries.map((e) => e.action).slice(0, 2), ['tag-create', 'remote-add']);
});

test('log: cursor pagination is stable and index-backed filters need no skip', async () => {
  const repo = initRepo('log');
  const shas: string[] = [];
  for (let i = 1; i <= 7; i += 1) {
    const rel = i % 2 === 0 ? 'even.txt' : 'odd.txt';
    if (i === 3) {
      // 关键词只出现在提交正文（body）里，验证索引同时检索 subject + body。
      writeFile(repo, rel, 'third line\n');
      gitSync(repo, ['add', '--', rel]);
      gitSync(repo, ['commit', '-m', 'commit 3', '-m', 'needle in body']);
      shas.push(head(repo));
      continue;
    }
    shas.push(commitFile(repo, rel, `line ${i}\n`, `commit ${i}${i === 5 ? ' special needle' : ''}`));
  }
  // 冷索引：过滤查询会懒建索引
  const filtered = await hist.getLog(repo, { limit: 2, search: 'needle' });
  assert.deepEqual(filtered.commits.map((c) => c.subject), ['commit 5 special needle', 'commit 3']);
  assert.ok(li.peekLogIndex(repo), 'filtered query must build and cache the log index');
  const byAuthor = await hist.getLog(repo, { limit: 10, author: 'atlas@example.com' });
  assert.equal(byAuthor.commits.length, 7);
  const byPath = await hist.getLog(repo, { limit: 10, path: 'even.txt' });
  assert.deepEqual(byPath.commits.map((c) => c.subject), ['commit 6', 'commit 4', 'commit 2']);
  // 游标分页：limit=3 翻完 7 条，无重复无遗漏
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await hist.getLog(repo, { limit: 3, before: cursor });
    pages += 1;
    seen.push(...page.commits.map((c) => c.sha));
    if (!page.hasMore) { assert.equal(page.nextCursor, null); break; }
    assert.equal(typeof page.nextCursor, 'string');
    cursor = page.nextCursor!;
    assert.ok(pages < 10);
  }
  assert.deepEqual([...seen].sort(), [...shas].sort(), 'cursor pages must cover every commit exactly once');
  assert.equal(new Set(seen).size, 7);
  // 带 ref 的游标分页（走 git 路径）
  const p1 = await hist.getLog(repo, { limit: 3, ref: 'main' });
  const p2 = await hist.getLog(repo, { limit: 3, ref: 'main', before: p1.nextCursor! });
  const p3 = await hist.getLog(repo, { limit: 3, ref: 'main', before: p2.nextCursor! });
  assert.equal(p1.commits.length, 3);
  assert.equal(p2.commits.length, 3);
  assert.equal(p3.commits.length, 1);
  assert.equal(p3.hasMore, false);
  assert.deepEqual([...p1.commits, ...p2.commits, ...p3.commits].map((c) => c.sha), [...shas].reverse());
  // --follow 文件历史仍可用
  const fh = await hist.getLog(repo, { limit: 10, path: 'odd.txt', follow: true });
  assert.deepEqual(fh.commits.map((c) => c.subject), ['commit 7', 'commit 5 special needle', 'commit 3', 'commit 1']);
});

test('actions: undo-last action reverses the latest undoable action', async () => {
  const repo = initRepo('undo-last');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeFile(repo, 'a.txt', 'changed\n');
  await runAction(repo, 'stage', { paths: ['a.txt'] });
  assert.match(porcelain(repo), /^M  a\.txt/m);
  const res = await runAction(repo, 'undo-last', {});
  assert.equal(res.ok, true);
  assert.equal(res.undone.action, 'stage');
  assert.match(porcelain(repo), /^ M a\.txt/m);
  const { listActionDefs } = await import('../server/git/actions.ts');
  assert.ok(listActionDefs().actions.some((a: { id: string }) => a.id === 'undo-last'));
});

