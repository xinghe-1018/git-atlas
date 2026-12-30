import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// 隔离：必须在加载任何 server 模块之前设置 GIT_ATLAS_HOME（repo.ts 懒读取该 env）。
const HOME_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-ops-home-'));
process.env.GIT_ATLAS_HOME = path.join(HOME_ROOT, 'state');
const { rememberRepo, forgetRepo } = await import('../server/git/repo.ts');
const { registerOpsRoutes } = await import('../server/routes/ops.ts');
const { HttpError } = await import('../server/errors.ts');
const ops = await import('../server/git/ops.ts');
const hist = await import('../server/git/history.ts');

const tempDirs: string[] = [];
const registered: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `git-atlas-ops-test-${prefix}-`));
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

function writeRepoFile(repo: string, rel: string, content: string): void {
  const abs = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function readRepoFile(repo: string, rel: string): string {
  return fs.readFileSync(path.join(repo, ...rel.split('/')), 'utf8');
}

function commitFile(repo: string, rel: string, content: string, msg: string): string {
  writeRepoFile(repo, rel, content);
  gitSync(repo, ['add', '--', rel]);
  gitSync(repo, ['commit', '-m', msg]);
  return gitSync(repo, ['rev-parse', 'HEAD']).trim();
}

function subjects(repo: string, revRange?: string): string[] {
  const args = ['log', '--reverse', '--format=%s'];
  if (revRange) args.push(revRange);
  return gitSync(repo, args).trim().split(/\r?\n/).filter(Boolean);
}

after(() => {
  for (const r of registered) {
    try { forgetRepo(r); } catch { /* ignore */ }
  }
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(HOME_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('branches: create, checkout, merge, rename, delete, detach', async () => {
  const repo = initRepo('branches');
  commitFile(repo, 'a.txt', 'base\n', 'base');

  const created = await ops.createBranch(repo, { name: 'feature', checkout: true });
  assert.equal(created.ok, true);
  assert.equal((await ops.listBranches(repo)).current, 'feature');
  commitFile(repo, 'feature.txt', 'feature\n', 'add feature');
  assert.equal((await ops.listBranches(repo)).local.find((b) => b.name === 'feature')?.current, true);

  const checkout = await ops.checkoutBranch(repo, { name: 'main' });
  assert.equal(checkout.ok, true);
  assert.equal((await ops.listBranches(repo)).current, 'main');

  const merged = await ops.mergeBranch(repo, { branch: 'feature' });
  assert.equal(merged.ok, true);
  assert.equal(merged.conflicted, false);
  assert.equal(readRepoFile(repo, 'feature.txt'), 'feature\n');

  const renamed = await ops.renameBranch(repo, { oldName: 'feature', newName: 'feature-renamed' });
  assert.equal(renamed.ok, true);
  let names = (await ops.listBranches(repo)).local.map((b) => b.name);
  assert.ok(names.includes('feature-renamed'));
  assert.ok(!names.includes('feature'));

  const deleted = await ops.deleteBranch(repo, { name: 'feature-renamed' });
  assert.equal(deleted.ok, true);
  names = (await ops.listBranches(repo)).local.map((b) => b.name);
  assert.ok(!names.includes('feature-renamed'));

  const side = await ops.createBranch(repo, { name: 'side', startPoint: 'main' });
  assert.equal(side.ok, true);
  await ops.checkoutBranch(repo, { name: 'side' });
  const sideSha = commitFile(repo, 'side.txt', 'side\n', 'side commit');
  await ops.checkoutBranch(repo, { name: 'main' });
  await assert.rejects(
    () => ops.deleteBranch(repo, { name: 'side' }),
    (e: any) => e instanceof HttpError && e.status === 422,
  );
  const forced = await ops.deleteBranch(repo, { name: 'side', force: true });
  assert.equal(forced.ok, true);

  const detached = await ops.checkoutBranch(repo, { name: sideSha });
  assert.equal(detached.ok, true);
  const st = await ops.listBranches(repo);
  assert.equal(st.detached, true);
  assert.equal(st.current, null);
  assert.equal(st.headSha, sideSha);
});

test('cherry-pick, reset, revert', async () => {
  const repo = initRepo('pickreset');
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  await ops.createBranch(repo, { name: 'src', checkout: true });
  const pickedCommit = commitFile(repo, 'picked.txt', 'picked\n', 'picked change');
  await ops.checkoutBranch(repo, { name: 'main' });

  const cp = await ops.cherryPick(repo, { sha: pickedCommit });
  assert.equal(cp.ok, true);
  assert.equal(readRepoFile(repo, 'picked.txt'), 'picked\n');

  // soft reset: HEAD moves back to base, picked.txt stays staged
  const soft = await ops.resetBranch(repo, { sha: base, mode: 'soft' });
  assert.equal(soft.ok, true);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
  assert.ok(gitSync(repo, ['status', '--porcelain']).includes('A  picked.txt'));

  const hard = await ops.resetBranch(repo, { sha: base, mode: 'hard' });
  assert.equal(hard.ok, true);
  assert.equal(gitSync(repo, ['status', '--porcelain']).trim(), '');

  // cherry-pick again, then revert it
  const cp2 = await ops.cherryPick(repo, { sha: pickedCommit });
  assert.equal(cp2.ok, true);
  const cpSha2 = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  // 同一秒内重放同一提交时 git 的 tree/parent/message/时间戳相同，SHA 可能与第一次相同；断言 HEAD 前进了且父提交是 base。
  assert.notEqual(cpSha2, base);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD^']).trim(), base);
  const revert = await ops.revertCommit(repo, { sha: cpSha2 });
  assert.equal(revert.ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'picked.txt')));
  assert.ok(subjects(repo).some((s) => /^Revert/.test(s)));

  const hard2 = await ops.resetBranch(repo, { sha: base, mode: 'hard' });
  assert.equal(hard2.ok, true);
  assert.equal(gitSync(repo, ['status', '--porcelain']).trim(), '');

  const nc = await ops.cherryPick(repo, { sha: pickedCommit, noCommit: true });
  assert.equal(nc.ok, true);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), base);
  assert.ok(gitSync(repo, ['status', '--porcelain']).includes('A  picked.txt'));

  await assert.rejects(
    () => ops.resetBranch(repo, { sha: base, mode: 'bogus' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );
});

test('tags: create lightweight/annotated, list, force, delete', async () => {
  const repo = initRepo('tags');
  const head = commitFile(repo, 'a.txt', 'a\n', 'base');

  const lw = await ops.createTag(repo, { name: 'v1.0' });
  assert.equal(lw.ok, true);
  const ann = await ops.createTag(repo, { name: 'v2.0', message: 'Release 2.0', target: head });
  assert.equal(ann.ok, true);

  const { tags } = await ops.listTags(repo);
  assert.equal(tags.length, 2);
  const t1 = tags.find((t) => t.name === 'v1.0')!;
  const t2 = tags.find((t) => t.name === 'v2.0')!;
  assert.equal(t1.annotated, false);
  assert.equal(t2.annotated, true);
  assert.equal(t2.message, 'Release 2.0');
  assert.equal(t2.sha, head);
  assert.equal(t2.shortSha, head.slice(0, 7));
  assert.equal(t1.sha, head);

  const forced = await ops.createTag(repo, { name: 'v1.0', message: 'forced', force: true });
  assert.equal(forced.ok, true);
  assert.equal((await ops.listTags(repo)).tags.find((t) => t.name === 'v1.0')?.annotated, true);

  const del = await ops.deleteTag(repo, { name: 'v1.0' });
  assert.equal(del.ok, true);
  assert.deepEqual((await ops.listTags(repo)).tags.map((t) => t.name), ['v2.0']);
});

test('stash: push, list, show, apply, pop, drop', async () => {
  const repo = initRepo('stash');
  commitFile(repo, 'a.txt', 'base\n', 'base');
  writeRepoFile(repo, 'a.txt', 'modified\n');
  writeRepoFile(repo, 'new.txt', 'untracked\n');

  const pushed = await ops.stashPush(repo, { message: 'wip test', includeUntracked: true });
  assert.equal(pushed.ok, true);
  assert.equal(readRepoFile(repo, 'a.txt'), 'base\n');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
  const logAfterStash = await hist.getLog(repo, { limit: 20 });
  assert.equal(logAfterStash.commits.length, 1, 'stash 内部提交不应混进历史时间线');
  assert.ok(logAfterStash.commits.every((c) => c.subject === 'base'));

  let { stashes } = await ops.listStashes(repo);
  assert.equal(stashes.length, 1);
  assert.equal(stashes[0].index, 0);
  assert.equal(stashes[0].message, 'wip test');
  assert.equal(stashes[0].branch, 'main');

  const shown = await ops.stashShow(repo, { index: 0 });
  assert.ok(shown.unified.includes('modified'));
  assert.equal(shown.binary, false);

  const applied = await ops.stashApply(repo, { index: 0 });
  assert.equal(applied.ok, true);
  assert.equal(readRepoFile(repo, 'a.txt'), 'modified\n');
  assert.equal(readRepoFile(repo, 'new.txt'), 'untracked\n');
  assert.equal((await ops.listStashes(repo)).stashes.length, 1);

  const dropped = await ops.stashDrop(repo, { index: 0 });
  assert.equal(dropped.ok, true);
  assert.equal((await ops.listStashes(repo)).stashes.length, 0);

  writeRepoFile(repo, 'a.txt', 'second\n');
  await ops.stashPush(repo, { message: 'second stash' });
  const popped = await ops.stashApply(repo, { index: 0, pop: true });
  assert.equal(popped.ok, true);
  assert.equal(readRepoFile(repo, 'a.txt'), 'second\n');
  assert.equal((await ops.listStashes(repo)).stashes.length, 0);
});

test('merge conflict: list/file, resolve ours/theirs/content/both, continue, abort', async () => {
  const repo = initRepo('merge-conflict');
  for (const f of ['shared.txt', 'other1.txt', 'other2.txt', 'other3.txt']) {
    writeRepoFile(repo, f, 'base\n');
  }
  gitSync(repo, ['add', '--', '.']);
  gitSync(repo, ['commit', '-m', 'base']);

  await ops.createBranch(repo, { name: 'conflict', checkout: true });
  writeRepoFile(repo, 'shared.txt', 'theirs\n');
  writeRepoFile(repo, 'other1.txt', 'theirs1\n');
  writeRepoFile(repo, 'other2.txt', 'theirs2\n');
  writeRepoFile(repo, 'other3.txt', 'theirs3\n');
  gitSync(repo, ['add', '--', '.']);
  gitSync(repo, ['commit', '-m', 'theirs side']);

  await ops.checkoutBranch(repo, { name: 'main' });
  writeRepoFile(repo, 'shared.txt', 'ours\n');
  writeRepoFile(repo, 'other1.txt', 'ours1\n');
  writeRepoFile(repo, 'other2.txt', 'ours2\n');
  writeRepoFile(repo, 'other3.txt', 'ours3\n');
  gitSync(repo, ['add', '--', '.']);
  gitSync(repo, ['commit', '-m', 'ours side']);

  const merge = await ops.mergeBranch(repo, { branch: 'conflict' });
  assert.equal(merge.ok, true);
  assert.equal(merge.conflicted, true);

  const list = await ops.listConflicts(repo);
  assert.equal(list.operation?.type, 'merge');
  assert.deepEqual(list.files.map((f) => f.path).sort(), ['other1.txt', 'other2.txt', 'other3.txt', 'shared.txt']);

  const cf = await ops.conflictFile(repo, 'shared.txt');
  assert.equal(cf.base, 'base\n');
  assert.equal(cf.ours, 'ours\n');
  assert.equal(cf.theirs, 'theirs\n');
  assert.equal(cf.binary, false);
  assert.equal(cf.hasBase && cf.hasOurs && cf.hasTheirs, true);
  assert.ok((cf.worktree || '').includes('<<<<<<<'));

  assert.equal((await ops.resolveConflict(repo, { path: 'shared.txt', strategy: 'ours' })).ok, true);
  assert.equal(readRepoFile(repo, 'shared.txt'), 'ours\n');
  assert.equal((await ops.resolveConflict(repo, { path: 'other1.txt', strategy: 'theirs' })).ok, true);
  assert.equal(readRepoFile(repo, 'other1.txt'), 'theirs1\n');
  assert.equal((await ops.resolveConflict(repo, { path: 'other2.txt', strategy: 'content', content: 'merged2\n' })).ok, true);
  assert.equal(readRepoFile(repo, 'other2.txt'), 'merged2\n');
  assert.equal((await ops.resolveConflict(repo, { path: 'other3.txt', strategy: 'both' })).ok, true);
  assert.equal(readRepoFile(repo, 'other3.txt'), 'ours3\n\ntheirs3\n');

  const afterResolve = await ops.listConflicts(repo);
  assert.equal(afterResolve.files.length, 0);
  assert.equal(afterResolve.operation?.type, 'merge');

  const cont = await ops.controlOperation(repo, 'continue');
  assert.equal(cont.ok, true);
  const mergeCommit = gitSync(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
  assert.equal(mergeCommit.length, 3);
  const mergeBody = gitSync(repo, ['log', '-1', '--format=%B']);
  assert.ok(!/^# Conflicts:/m.test(mergeBody), 'merge commit message should not keep conflict comments');
  assert.equal((await ops.listConflicts(repo)).operation, null);

  // abort path
  await ops.createBranch(repo, { name: 'conflict2', checkout: true });
  commitFile(repo, 'shared.txt', 'theirs2\n', 'theirs2');
  await ops.checkoutBranch(repo, { name: 'main' });
  commitFile(repo, 'shared.txt', 'ours2\n', 'ours2');
  const merge2 = await ops.mergeBranch(repo, { branch: 'conflict2' });
  assert.equal(merge2.conflicted, true);
  assert.equal((await ops.controlOperation(repo, 'abort')).ok, true);
  const afterAbort = await ops.listConflicts(repo);
  assert.equal(afterAbort.operation, null);
  assert.equal(afterAbort.files.length, 0);
  assert.equal(readRepoFile(repo, 'shared.txt'), 'ours2\n');

  await assert.rejects(
    () => ops.controlOperation(repo, 'continue'),
    (e: any) => e instanceof HttpError && e.status === 400,
  );
});

test('conflicts: binary file detection', async () => {
  const repo = initRepo('conflict-bin');
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 4]));
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'base bin']);

  await ops.createBranch(repo, { name: 'side', checkout: true });
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 9, 8, 7, 0, 6]));
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'side bin']);

  await ops.checkoutBranch(repo, { name: 'main' });
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 5, 4, 3, 0, 2]));
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'main bin']);

  const merge = await ops.mergeBranch(repo, { branch: 'side' });
  assert.equal(merge.ok, true);
  assert.equal(merge.conflicted, true);
  const cf = await ops.conflictFile(repo, 'bin.dat');
  assert.equal(cf.binary, true);
  assert.equal(cf.hasBase && cf.hasOurs && cf.hasTheirs, true);
  assert.equal(cf.base, null);
  assert.equal(cf.ours, null);
  assert.equal(cf.theirs, null);
  assert.equal(cf.worktree, null);
  await ops.controlOperation(repo, 'abort');
});

test('rebase conflict and abort', async () => {
  const repo = initRepo('rebase-conflict');
  commitFile(repo, 'shared.txt', 'base\n', 'base');
  await ops.createBranch(repo, { name: 'topic', checkout: true });
  commitFile(repo, 'shared.txt', 'topic\n', 'topic change');
  await ops.checkoutBranch(repo, { name: 'main' });
  commitFile(repo, 'shared.txt', 'main\n', 'main change');
  await ops.checkoutBranch(repo, { name: 'topic' });

  const res = await ops.rebaseBranch(repo, { onto: 'main' });
  assert.equal(res.ok, true);
  assert.equal(res.conflicted, true);
  const list = await ops.listConflicts(repo);
  assert.equal(list.operation?.type, 'rebase');
  assert.deepEqual(list.files.map((f) => f.path), ['shared.txt']);

  const aborted = await ops.controlOperation(repo, 'abort');
  assert.equal(aborted.ok, true);
  const afterAbort = await ops.listConflicts(repo);
  assert.equal(afterAbort.operation, null);
  assert.equal(afterAbort.files.length, 0);
  assert.equal((await ops.listBranches(repo)).current, 'topic');
  assert.equal(readRepoFile(repo, 'shared.txt'), 'topic\n');
  await ops.checkoutBranch(repo, { name: 'main' });
  assert.equal(readRepoFile(repo, 'shared.txt'), 'main\n');
});

test('interactive rebase: reorder, reword, squash, fixup, omit/drop', async () => {
  const repo = initRepo('irebase');
  const base = commitFile(repo, 'base.txt', 'base\n', 'base');
  const c1 = commitFile(repo, 'f1.txt', '1\n', 'one');
  const c2 = commitFile(repo, 'f2.txt', '2\n', 'two');
  const c3 = commitFile(repo, 'f3.txt', '3\n', 'three');
  const c4 = commitFile(repo, 'f4.txt', '4\n', 'four');

  const plan = await ops.rebasePlan(repo, base);
  assert.equal(plan.base, base);
  assert.deepEqual(plan.commits.map((c) => c.subject), ['one', 'two', 'three', 'four']);
  assert.deepEqual(plan.commits.map((c) => c.sha), [c1, c2, c3, c4]);

  const res = await ops.rebaseInteractive(repo, {
    base,
    steps: [
      { action: 'reword', sha: c2, message: 'TWO REWORDED' },
      { action: 'pick', sha: c1 },
      { action: 'squash', sha: c3, message: 'MERGED THREE' },
      { action: 'fixup', sha: c4 },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.conflicted, false);
  assert.deepEqual(subjects(repo), ['base', 'TWO REWORDED', 'MERGED THREE']);
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD~2']).trim(), base);
  assert.notEqual(gitSync(repo, ['rev-parse', 'HEAD~1']).trim(), c2);
  for (const f of ['base.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']) {
    assert.ok(fs.existsSync(path.join(repo, f)), f);
  }

  const mark = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  const c5 = commitFile(repo, 'f5.txt', '5\n', 'five');
  const c6 = commitFile(repo, 'f6.txt', '6\n', 'six');
  assert.ok(c5 && c6);
  const omitted = await ops.rebaseInteractive(repo, {
    base: mark,
    steps: [{ action: 'pick', sha: c6 }],
  });
  assert.equal(omitted.ok, true);
  assert.deepEqual(subjects(repo), ['base', 'TWO REWORDED', 'MERGED THREE', 'six']);
  assert.ok(!fs.existsSync(path.join(repo, 'f5.txt')));
  assert.ok(fs.existsSync(path.join(repo, 'f6.txt')));

  // default squash concatenates original messages
  const beforeSquash = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  const c7 = commitFile(repo, 'f7.txt', '7\n', 'seven');
  const c8 = commitFile(repo, 'f8.txt', '8\n', 'eight');
  const squashed = await ops.rebaseInteractive(repo, {
    base: beforeSquash,
    steps: [
      { action: 'pick', sha: c7 },
      { action: 'squash', sha: c8 },
    ],
  });
  assert.equal(squashed.ok, true);
  const body = gitSync(repo, ['log', '-1', '--format=%B']).trim();
  assert.ok(body.includes('seven'));
  assert.ok(body.includes('eight'));
  assert.ok(fs.existsSync(path.join(repo, 'f7.txt')) && fs.existsSync(path.join(repo, 'f8.txt')));

  // explicit drop
  const beforeDrop = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  const c9 = commitFile(repo, 'f9.txt', '9\n', 'nine');
  const dropped = await ops.rebaseInteractive(repo, {
    base: beforeDrop,
    steps: [{ action: 'drop', sha: c9 }],
  });
  assert.equal(dropped.ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'f9.txt')));
  assert.ok(!subjects(repo).includes('nine'));
});

test('worktrees: add, list, remove, prune', async () => {
  const repo = initRepo('worktrees');
  commitFile(repo, 'a.txt', 'a\n', 'base');
  const parent = mkTemp('worktree-parent');
  const linked = path.join(parent, 'linked');
  const detached = path.join(parent, 'detached');

  const added = await ops.addWorktree(repo, { path: linked, newBranch: 'wt-branch' });
  assert.equal(added.ok, true);
  assert.equal(readRepoFile(linked, 'a.txt'), 'a\n');

  const addedDetached = await ops.addWorktree(repo, { path: detached, commitish: 'HEAD' });
  assert.equal(addedDetached.ok, true);

  let { worktrees } = await ops.listWorktrees(repo);
  assert.equal(worktrees.length, 3);
  const mainWt = worktrees.find((w) => w.isMain)!;
  assert.equal(mainWt.branch, 'main');
  const linkedWt = worktrees.find((w) => path.resolve(w.path) === path.resolve(linked))!;
  assert.equal(linkedWt.branch, 'wt-branch');
  assert.equal(linkedWt.isMain, false);
  assert.ok(linkedWt.shortHead.length > 0);
  const detachedWt = worktrees.find((w) => path.resolve(w.path) === path.resolve(detached))!;
  assert.equal(detachedWt.detached, true);
  assert.equal(detachedWt.branch, null);

  const removedDetached = await ops.removeWorktree(repo, { path: detached });
  assert.equal(removedDetached.ok, true);
  assert.ok(!fs.existsSync(detached));
  ({ worktrees } = await ops.listWorktrees(repo));
  assert.equal(worktrees.length, 2);

  // dirty worktree needs force
  writeRepoFile(linked, 'dirty.txt', 'dirty\n');
  await assert.rejects(
    () => ops.removeWorktree(repo, { path: linked }),
    (e: any) => e instanceof HttpError && e.status === 422,
  );
  const forced = await ops.removeWorktree(repo, { path: linked, force: true });
  assert.equal(forced.ok, true);
  ({ worktrees } = await ops.listWorktrees(repo));
  assert.equal(worktrees.length, 1);

  const pruned = await ops.pruneWorktrees(repo);
  assert.equal(pruned.ok, true);
});

test('bisect: start, state, mark good/bad/skip, reset', async () => {
  const repo = initRepo('bisect');
  const c1 = commitFile(repo, 'a.txt', '1\n', 'c1');
  const c2 = commitFile(repo, 'a.txt', '2\n', 'c2');
  const c3 = commitFile(repo, 'a.txt', '3\n', 'c3');
  commitFile(repo, 'a.txt', '4\n', 'c4');
  const c5 = commitFile(repo, 'a.txt', '5\n', 'c5');

  assert.equal((await ops.getBisectState(repo)).active, false);

  const start = await ops.startBisect(repo, { bad: c5, good: c1 });
  assert.equal(start.ok, true);
  let state = await ops.getBisectState(repo);
  assert.equal(state.active, true);
  assert.equal(state.startSha, c5);
  assert.equal(state.currentSha, c3);
  assert.ok(state.currentSubject);
  assert.ok(state.log.some((e) => e.kind === 'start'));
  assert.ok(state.log.some((e) => e.kind === 'good' && e.sha === c1));
  assert.ok(state.log.some((e) => e.kind === 'bad' && e.sha === c5));
  assert.deepEqual(state.steps, { good: 1, bad: 1 });
  assert.equal(typeof state.remaining, 'number');

  // c3 is the first bad commit: mark c3 bad -> bisect checks out c2
  const markBad = await ops.markBisect(repo, { term: 'bad' });
  assert.equal(markBad.ok, true);
  state = await ops.getBisectState(repo);
  assert.equal(state.currentSha, c2);

  // mark c2 good -> concludes first bad commit c3
  const markGood = await ops.markBisect(repo, { term: 'good' });
  assert.equal(markGood.ok, true);
  state = await ops.getBisectState(repo);
  assert.ok(state.log.some((e) => e.kind === 'range' && e.sha === c3));
  assert.ok(/first bad commit/i.test(markGood.output) || state.log.some((e) => e.kind === 'range' && e.sha === c3));

  const reset = await ops.resetBisect(repo);
  assert.equal(reset.ok, true);
  state = await ops.getBisectState(repo);
  assert.equal(state.active, false);
  assert.equal(state.log.length, 0);
  assert.equal((await ops.listBranches(repo)).current, 'main');
  assert.equal(gitSync(repo, ['rev-parse', 'HEAD']).trim(), c5);

  // skip keeps bisect active
  assert.equal((await ops.startBisect(repo, { bad: c5, good: c1 })).ok, true);
  const skipped = await ops.markBisect(repo, { term: 'skip' });
  assert.equal(skipped.ok, true);
  state = await ops.getBisectState(repo);
  assert.equal(state.active, true);
  assert.ok(state.log.some((e) => e.kind === 'skip'));
  await ops.resetBisect(repo);

  await assert.rejects(
    () => ops.markBisect(repo, { term: 'bogus' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );
});

test('remotes: add, push, fetch, pull, remote branch checkout, tags, rename/remove', async () => {
  const remoteDir = mkTemp('remote-bare');
  gitSync(remoteDir, ['init', '--bare', '-b', 'main']);

  const a = initRepo('remote-a');
  commitFile(a, 'shared.txt', 'v1\n', 'base');
  assert.equal((await ops.addRemote(a, { name: 'origin', url: remoteDir })).ok, true);
  const remotes = (await ops.listRemotes(a)).remotes;
  assert.equal(remotes.length, 1);
  assert.equal(remotes[0].name, 'origin');

  const push = await ops.pushRemote(a, { remote: 'origin', branch: 'main', setUpstream: true });
  assert.equal(push.ok, true);

  // clone B
  const parentB = mkTemp('remote-b');
  const b = path.join(parentB, 'clone');
  gitSync(parentB, ['clone', remoteDir, b]);
  gitSync(b, ['config', 'user.name', 'Atlas Test']);
  gitSync(b, ['config', 'user.email', 'atlas@example.com']);
  gitSync(b, ['config', 'commit.gpgsign', 'false']);
  gitSync(b, ['config', 'core.autocrlf', 'false']);
  registerRepo(b);
  assert.equal(readRepoFile(b, 'shared.txt'), 'v1\n');

  // A commits + pushes; B pulls ff-only
  commitFile(a, 'shared.txt', 'v2\n', 'v2');
  assert.equal((await ops.pushRemote(a, { remote: 'origin', branch: 'main' })).ok, true);
  const pulled = await ops.pullRemote(b, { mode: 'ff-only' });
  assert.equal(pulled.ok, true);
  assert.equal(readRepoFile(b, 'shared.txt'), 'v2\n');

  // A creates feature branch and pushes
  await ops.createBranch(a, { name: 'feature', checkout: true });
  commitFile(a, 'feature.txt', 'feat\n', 'feature commit');
  assert.equal((await ops.pushRemote(a, { remote: 'origin', branch: 'feature', setUpstream: true })).ok, true);

  // B fetches + checks out remote branch
  assert.equal((await ops.fetchRemote(b, { remote: 'origin' })).ok, true);
  const bBranches = await ops.listBranches(b);
  assert.ok(bBranches.remote.some((r) => r.name === 'origin/feature' && r.remote === 'origin'));
  const co = await ops.checkoutBranch(b, { name: 'origin/feature' });
  assert.equal(co.ok, true);
  const afterCo = await ops.listBranches(b);
  assert.equal(afterCo.current, 'feature');
  assert.equal(afterCo.local.find((x) => x.name === 'feature')?.upstream, 'origin/feature');
  assert.equal(readRepoFile(b, 'feature.txt'), 'feat\n');

  // push tag + delete tag locally and remotely
  assert.equal((await ops.createTag(a, { name: 'v1.0', message: 'tag v1' })).ok, true);
  assert.equal((await ops.pushTag(a, { remote: 'origin', name: 'v1.0' })).ok, true);
  assert.ok(gitSync(remoteDir, ['tag', '-l']).split(/\r?\n/).includes('v1.0'));
  const tagDel = await ops.deleteTag(a, { name: 'v1.0', remoteName: 'origin' });
  assert.equal(tagDel.ok, true);
  assert.equal(gitSync(remoteDir, ['tag', '-l']).trim(), '');
  assert.equal((await ops.listTags(a)).tags.length, 0);

  // set-url / rename / remove remote on B
  assert.equal((await ops.addRemote(b, { name: 'upstream', url: remoteDir })).ok, true);
  assert.equal((await ops.setRemoteUrl(b, { name: 'upstream', url: remoteDir, push: true })).ok, true);
  assert.equal((await ops.renameRemote(b, { oldName: 'upstream', newName: 'mirror' })).ok, true);
  assert.ok((await ops.listRemotes(b)).remotes.some((r) => r.name === 'mirror'));
  assert.equal((await ops.removeRemote(b, { name: 'mirror' })).ok, true);
  assert.ok(!(await ops.listRemotes(b)).remotes.some((r) => r.name === 'mirror'));

  // delete remote branch from A
  await ops.checkoutBranch(a, { name: 'main' });
  const delRemote = await ops.deleteBranch(a, { name: 'origin/feature', remote: true });
  assert.equal(delRemote.ok, true);
  assert.ok(!gitSync(remoteDir, ['branch', '--list']).split(/\r?\n/).some((l) => l.trim() === 'feature'));
});

test('clean preview/clean and reflog', async () => {
  const repo = initRepo('clean');
  const base = commitFile(repo, 'a.txt', 'a\n', 'base');
  writeRepoFile(repo, 'untracked.txt', 'u\n');
  fs.mkdirSync(path.join(repo, 'untracked-dir'));
  writeRepoFile(repo, 'untracked-dir/inner.txt', 'i\n');

  const preview = await ops.cleanPreview(repo);
  assert.ok(preview.files.includes('untracked.txt'));
  assert.ok(preview.dirs.includes('untracked-dir'));

  const cleanOne = await ops.cleanUntracked(repo, { paths: ['untracked.txt'] });
  assert.equal(cleanOne.ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'untracked.txt')));
  assert.ok(fs.existsSync(path.join(repo, 'untracked-dir')));

  const cleanDir = await ops.cleanUntracked(repo, { paths: ['untracked-dir'] });
  assert.equal(cleanDir.ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'untracked-dir')));

  writeRepoFile(repo, 'ignored.log', 'ignored\n');
  const ignored = await ops.cleanUntracked(repo, { includeIgnored: true });
  assert.equal(ignored.ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'ignored.log')));

  const second = commitFile(repo, 'a.txt', 'b\n', 'second');
  const log = await ops.listReflog(repo, { limit: 10 });
  assert.ok(log.entries.length >= 2);
  assert.equal(log.entries[0].index, 0);
  assert.ok(log.entries[0].selector.startsWith('HEAD@{0}'));
  assert.equal(log.entries[0].action, 'commit');
  assert.ok(log.entries[0].message.includes('second'));
  assert.equal(log.entries[0].sha, second);
  assert.equal(log.entries[0].shortSha, second.slice(0, 7));
  assert.notEqual(base, second);
});

test('submodules: list configured entries', async () => {
  const repo = initRepo('submodules');
  commitFile(repo, 'a.txt', 'a\n', 'base');
  // .gitmodules without network access: configuration present but no submodule dir
  writeRepoFile(repo, '.gitmodules',
    '[submodule "libs/demo"]\n\tpath = libs/demo\n\turl = https://example.invalid/demo.git\n\tbranch = main\n');
  gitSync(repo, ['add', '--', '.gitmodules']);
  gitSync(repo, ['commit', '-m', 'add gitmodules']);
  const { submodules } = await ops.listSubmodules(repo);
  assert.equal(submodules.length, 1);
  assert.equal(submodules[0].name, 'libs/demo');
  assert.equal(submodules[0].path, 'libs/demo');
  assert.equal(submodules[0].url, 'https://example.invalid/demo.git');
  assert.equal(submodules[0].branch, 'main');
  assert.equal(submodules[0].configured, true);
  assert.equal(submodules[0].sha, null);
  const synced = await ops.syncSubmodules(repo, { recursive: true });
  assert.equal(synced.ok, true);
});

test('conflicts: GBK/GB18030 text is decoded as text (not binary); both keeps both sides', async () => {
  const repo = initRepo('gbk-conflict');
  const writeRaw = (rel: string, bytes: number[]) => fs.writeFileSync(path.join(repo, rel), Buffer.from(bytes));
  // GBK: 中=D6D0 甲=BCD7 乙=D2D2
  writeRaw('gbk.txt', [0xD6, 0xD0, 0x0A]);
  gitSync(repo, ['add', '--', 'gbk.txt']);
  gitSync(repo, ['commit', '-m', 'gbk base']);
  await ops.createBranch(repo, { name: 'side', checkout: true });
  writeRaw('gbk.txt', [0xD6, 0xD0, 0xD2, 0xD2, 0x0A]);
  gitSync(repo, ['add', '--', 'gbk.txt']);
  gitSync(repo, ['commit', '-m', 'gbk theirs']);
  await ops.checkoutBranch(repo, { name: 'main' });
  writeRaw('gbk.txt', [0xD6, 0xD0, 0xBC, 0xD7, 0x0A]);
  gitSync(repo, ['add', '--', 'gbk.txt']);
  gitSync(repo, ['commit', '-m', 'gbk ours']);
  await ops.checkoutBranch(repo, { name: 'side' });
  const merged = await ops.mergeBranch(repo, { branch: 'main' });
  assert.equal(merged.conflicted, true);
  const cf = await ops.conflictFile(repo, 'gbk.txt');
  assert.equal(cf.binary, false);
  assert.equal(cf.base, '中\n');
  assert.equal(cf.ours, '中乙\n');
  assert.equal(cf.theirs, '中甲\n');
  assert.ok(cf.worktree && cf.worktree.includes('中乙') && cf.worktree.includes('中甲'));
  const both = await ops.resolveConflict(repo, { path: 'gbk.txt', strategy: 'both' });
  assert.equal(both.ok, true);
  // resolveConflict writes the decoded text back as UTF-8.
  const mergedText = fs.readFileSync(path.join(repo, 'gbk.txt'), 'utf8');
  assert.ok(mergedText.includes('中乙'), mergedText);
  assert.ok(mergedText.includes('中甲'), mergedText);
  await ops.controlOperation(repo, 'abort');
});

function gb18030Decode(buf: Buffer): string {
  return new TextDecoder('gb18030').decode(buf);
}

test('conflicts: binary file with NUL bytes is still reported binary', async () => {
  const repo = initRepo('nul-conflict');
  writeRepoFile(repo, 'bin.dat', 'a\0b\n');
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'base bin']);
  await ops.createBranch(repo, { name: 'side', checkout: true });
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 0]));
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'side bin']);
  await ops.checkoutBranch(repo, { name: 'main' });
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 3, 4, 0]));
  gitSync(repo, ['add', '--', 'bin.dat']);
  gitSync(repo, ['commit', '-m', 'main bin']);
  const merged = await ops.mergeBranch(repo, { branch: 'side' });
  assert.equal(merged.conflicted, true);
  const cf = await ops.conflictFile(repo, 'bin.dat');
  assert.equal(cf.binary, true);
  assert.equal(cf.ours, null);
  await ops.controlOperation(repo, 'abort');
});

test('clean: preview includes ignored files when includeIgnored; execution matches preview', async () => {
  const repo = initRepo('clean-ignored');
  commitFile(repo, '.gitignore', 'ignored.txt\n', 'add gitignore');
  writeRepoFile(repo, 'ignored.txt', 'secret ignored\n');
  writeRepoFile(repo, 'keep.txt', 'untracked\n');
  const normal = await ops.cleanPreview(repo, false);
  assert.deepEqual(normal.files.sort(), ['keep.txt']);
  assert.equal(normal.files.includes('ignored.txt'), false);
  const withIgnored = await ops.cleanPreview(repo, true);
  assert.deepEqual(withIgnored.files.sort(), ['ignored.txt', 'keep.txt']);
  await assert.rejects(() => ops.cleanUntracked(repo, { includeIgnored: false, paths: ['ignored.txt'] }), /不在可清理/);
  assert.ok(fs.existsSync(path.join(repo, 'ignored.txt')));
  const cleaned = await ops.cleanUntracked(repo, { includeIgnored: true, paths: ['ignored.txt'] });
  assert.equal(cleaned.ok, true);
  assert.equal(fs.existsSync(path.join(repo, 'ignored.txt')), false);
  assert.ok(fs.existsSync(path.join(repo, 'keep.txt')));
});

test('interactive rebase: reword message survives a conflict and continue', async () => {
  const repo = initRepo('irebase-conflict');
  commitFile(repo, 'shared.txt', 'base\n', 'base');
  const baseBranch = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  await ops.createBranch(repo, { name: 'feat', checkout: true });
  const c1 = commitFile(repo, 'shared.txt', 'feature-1\n', 'one');
  const c2 = commitFile(repo, 'other.txt', 'feature-2\n', 'two');
  await ops.checkoutBranch(repo, { name: 'main' });
  commitFile(repo, 'shared.txt', 'main-1\n', 'main change');
  // Rebase feat onto main's tip; c1..c2 are the commits in main..feat and c1 conflicts.
  const ontoMain = gitSync(repo, ['rev-parse', 'HEAD']).trim();
  await ops.checkoutBranch(repo, { name: 'feat' });
  const started = await ops.rebaseInteractive(repo, {
    base: ontoMain,
    steps: [
      { action: 'pick', sha: c1 },
      { action: 'reword', sha: c2, message: 'TWO REWORDED' },
    ],
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.conflicted, true);
  const conflicts = await ops.listConflicts(repo);
  assert.equal(conflicts.operation?.type, 'rebase');
  assert.deepEqual(conflicts.files.map((f) => f.path), ['shared.txt']);
  const resolved = await ops.resolveConflict(repo, { path: 'shared.txt', strategy: 'content', content: 'resolved\n' });
  assert.equal(resolved.ok, true);
  const continued = await ops.controlOperation(repo, 'continue');
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.equal((await ops.listConflicts(repo)).operation, null);
  assert.deepEqual(subjects(repo), ['base', 'main change', 'one', 'TWO REWORDED']);
  assert.equal(readRepoFile(repo, 'shared.txt'), 'resolved\n');
  assert.equal(readRepoFile(repo, 'other.txt'), 'feature-2\n');
});

test('routes: registerOpsRoutes exposes ops endpoints and validates input', async () => {
  const repo = initRepo('routes');
  commitFile(repo, 'a.txt', 'a\n', 'base');
  commitFile(repo, 'a.txt', 'b\n', 'second');
  await ops.createTag(repo, { name: 'v0', message: 'tag0' });
  writeRepoFile(repo, 'dirty.txt', 'dirty\n');
  await ops.stashPush(repo, { message: 'stash0', includeUntracked: true });

  const app = express();
  app.use(express.json());
  registerOpsRoutes(app);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: (err as Error)?.message || 'err' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const q = `repo=${encodeURIComponent(repo)}`;
  const get = async (p: string) => {
    const r = await fetch(`${baseUrl}${p}`);
    return { status: r.status, body: (await r.json()) as any };
  };
  const post = async (p: string, body: unknown) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as any };
  };

  try {
    const branches = await get(`/api/branches/list?${q}`);
    assert.equal(branches.status, 200);
    assert.equal(branches.body.current, 'main');

    const created = await post('/api/branches/create', { repo, name: 'api-branch' });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.ok((await get(`/api/branches/list?${q}`)).body.local.some((b: any) => b.name === 'api-branch'));

    const badName = await post('/api/branches/create', { repo, name: '-evil' });
    assert.equal(badName.status, 400);
    assert.ok(badName.body.error);

    const unreg = await get(`/api/branches/list?repo=${encodeURIComponent(path.join(os.tmpdir(), 'git-atlas-not-open-' + Date.now()))}`);
    assert.equal(unreg.status, 400);

    const noOp = await post('/api/ops/continue', { repo });
    assert.equal(noOp.status, 400);

    for (const ep of [
      `/api/remotes/list?${q}`,
      `/api/tags/list?${q}`,
      `/api/stash/list?${q}`,
      `/api/conflicts/list?${q}`,
      `/api/worktrees?${q}`,
      `/api/submodules?${q}`,
      `/api/bisect?${q}`,
      `/api/advanced/clean-preview?${q}`,
      `/api/reflog?${q}`,
      `/api/advanced/rebase-plan?${q}&base=HEAD~1`,
      `/api/advanced/rebase-plan?${q}&base=HEAD`,
    ]) {
      const res = await get(ep);
      assert.equal(res.status, 200, ep + ' -> ' + JSON.stringify(res.body));
    }
    assert.equal((await get(`/api/tags/list?${q}`)).body.tags[0].name, 'v0');
    assert.equal((await get(`/api/stash/list?${q}`)).body.stashes.length, 1);
    assert.ok((await get(`/api/reflog?${q}`)).body.entries.length >= 1);
    assert.equal((await get(`/api/advanced/rebase-plan?${q}&base=HEAD~1`)).body.commits.length, 1);
    assert.equal((await get(`/api/advanced/clean-preview?${q}`)).body.files.length, 0);
    assert.equal((await get(`/api/bisect?${q}`)).body.active, false);

    const cf = await get(`/api/conflicts/file?${q}&path=../secret`);
    assert.equal(cf.status, 400);

    // POST routes for stash + bisect round-trip through HTTP
    const pop = await post('/api/stash/apply', { repo, index: 0, pop: true });
    assert.equal(pop.status, 200);
    assert.equal(pop.body.ok, true);
    assert.equal(readRepoFile(repo, 'dirty.txt'), 'dirty\n');

    const bisectStart = await post('/api/bisect/start', { repo, bad: 'HEAD', good: 'HEAD~1' });
    assert.equal(bisectStart.status, 200);
    assert.equal((await get(`/api/bisect?${q}`)).body.active, true);
    const bisectReset = await post('/api/bisect/reset', { repo });
    assert.equal(bisectReset.status, 200);
    assert.equal((await get(`/api/bisect?${q}`)).body.active, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
