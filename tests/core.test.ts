import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-core-'));
process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');
process.env.GIT_AUTHOR_NAME = 'Test Author';
process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
process.env.GIT_COMMITTER_NAME = 'Test Author';
process.env.GIT_COMMITTER_EMAIL = 'test@example.com';

const repoMod = await import('../server/git/repo.ts');
const wt = await import('../server/git/worktree.ts');
const hist = await import('../server/git/history.ts');

let repoPath = '';
let repo = '';

before(async () => {
  repoPath = path.join(TMP, 'demo-repo');
  await repoMod.initRepo({ path: repoPath, initialBranch: 'main' });
  repo = repoPath;
  await repoMod.initRepo({ path: repoPath, initialBranch: 'main' }).catch(() => {});
  await repoMod.rememberRepo(repo);
});

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('init/open/empty status', async () => {
  const info = await repoMod.openRepo(repo);
  assert.equal(info.name, 'demo-repo');
  assert.equal(info.isEmpty, true);
  assert.equal(info.branch, 'main');
  const st = await wt.getWorktreeStatus(repo);
  assert.equal(st.clean, true);
  const log = await hist.getLog(repo, { limit: 10 });
  assert.equal(log.commits.length, 0);
});

test('untracked diff, stage, commit root', async () => {
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\nworld\n');
  let st = await wt.getWorktreeStatus(repo);
  assert.equal(st.counts.untracked, 1);
  const d = await wt.getDiff(repo, 'a.txt', false);
  assert.equal(d.untracked, true);
  assert.match(d.unified, /new file mode/);
  assert.equal(d.newText, 'hello\nworld\n');
  await wt.stagePaths(repo, ['a.txt']);
  st = await wt.getWorktreeStatus(repo);
  assert.equal(st.counts.staged, 1);
  const ds = await wt.getDiff(repo, 'a.txt', true);
  assert.equal(ds.staged, true);
  assert.equal(ds.oldText, null);
  assert.equal(ds.newText, 'hello\nworld\n');
  const c = await wt.commitChanges(repo, { message: 'first commit\n\nbody line' });
  assert.match(c.sha, /^[0-9a-f]{40}$/);
  assert.equal(c.subject, 'first commit');
  const log = await hist.getLog(repo, { limit: 10 });
  assert.equal(log.commits.length, 1);
  assert.equal(log.commits[0].subject, 'first commit');
  const detail = await hist.getCommitDetail(repo, c.sha);
  assert.equal(detail.files.length, 1);
  assert.equal(detail.files[0].path, 'a.txt');
  assert.equal(detail.files[0].status, 'A');
  assert.equal(detail.files[0].additions, 2);
  assert.equal(detail.diff, undefined, '默认提交详情不携带整段 patch');
  const detailWithPatch = await hist.getCommitDetail(repo, c.sha, { patch: true });
  assert.match(detailWithPatch.diff || '', /\+hello/);
  assert.equal(detail.body, 'body line');
});

test('modify file + stage hunk selectively', async () => {
  const base = Array.from({ length: 22 }, (_, i) => 'line' + (i + 1));
  fs.writeFileSync(path.join(repo, 'a.txt'), base.join('\n') + '\n');
  await wt.stagePaths(repo, ['a.txt']);
  await wt.commitChanges(repo, { message: 'expand a.txt' });
  const changed = [...base];
  changed[0] = 'HELLO';
  changed[21] = 'TAIL';
  fs.writeFileSync(path.join(repo, 'a.txt'), changed.join('\n') + '\n');
  const d = await wt.getDiff(repo, 'a.txt', false);
  assert.equal(d.untracked, false);
  assert.equal(d.oldText, base.join('\n') + '\n');
  assert.equal(d.newText, changed.join('\n') + '\n');
  const parts = wt.splitUnifiedHunks(d.unified);
  assert.equal(parts.hunks.length, 2, 'expected 2 hunks: ' + JSON.stringify(parts.hunks));
  // stage only second hunk
  const r = await wt.stageHunk(repo, { path: 'a.txt', hunkIndex: 1, staged: false });
  assert.equal(r.ok, true);
  const st = await wt.getWorktreeStatus(repo);
  const f = st.files.find((x) => x.path === 'a.txt')!;
  assert.equal(f.staged, true);
  assert.equal(f.unstaged, true);
  const stagedDiff = await wt.getDiff(repo, 'a.txt', true);
  assert.match(stagedDiff.unified, /\+TAIL/);
  assert.doesNotMatch(stagedDiff.unified, /\+HELLO/);
  // unstage that hunk again
  const sh = wt.splitUnifiedHunks(stagedDiff.unified).hunks;
  await wt.stageHunk(repo, { path: 'a.txt', hunkIndex: 0, staged: true });
  const st2 = await wt.getWorktreeStatus(repo);
  const f2 = st2.files.find((x) => x.path === 'a.txt')!;
  assert.equal(f2.staged, false);
});

test('discard changes', async () => {
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\nworld\n');
  await wt.discardPaths(repo, ['a.txt']);
  const st = await wt.getWorktreeStatus(repo);
  assert.equal(st.clean, true);
  fs.writeFileSync(path.join(repo, 'temp.txt'), 'tmp\n');
  await wt.discardPaths(repo, ['temp.txt']);
  assert.equal(fs.existsSync(path.join(repo, 'temp.txt')), false);
});

test('branches, merge commit detail, blame, file history', async () => {
  const { execFileSync } = await import('node:child_process');
  const g = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  g(['switch', '-c', 'feature']);
  fs.writeFileSync(path.join(repo, 'b.txt'), 'feature file\nline two\n');
  await wt.stagePaths(repo, ['b.txt']);
  await wt.commitChanges(repo, { message: 'add feature file' });
  g(['switch', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\nworld\nmain-change\n');
  await wt.stagePaths(repo, ['a.txt']);
  await wt.commitChanges(repo, { message: 'main change' });
  g(['merge', '--no-ff', '--no-edit', 'feature']);
  const log = await hist.getLog(repo, { limit: 10 });
  assert.equal(log.commits.length, 5);
  const merge = log.commits.find((c) => c.parents.length === 2)!;
  assert.ok(merge, 'merge commit exists');
  assert.ok(merge.refs.some((r) => r.type === 'branch' && r.name === 'main' && r.isHead));
  assert.ok(log.commits.some((c) => c.refs.some((r) => r.name === 'feature')));
  const detail = await hist.getCommitDetail(repo, merge.sha);
  assert.equal(detail.parents.length, 2);
  assert.ok(detail.files.some((f) => f.path === 'b.txt'));
  // blame
  const blame = await hist.getBlame(repo, 'b.txt');
  assert.equal(blame.lines.length, 2);
  assert.equal(blame.lines[0].text, 'feature file');
  assert.equal(blame.lines[0].author, 'Test Author');
  assert.equal(blame.lines[1].line, 2);
  // windowed blame: only requested range crosses the API, hasMore signals continuation
  const blameWin1 = await hist.getBlame(repo, 'b.txt', undefined, { offset: 0, limit: 1 });
  assert.equal(blameWin1.lines.length, 1);
  assert.equal(blameWin1.lines[0].line, 1);
  assert.equal(blameWin1.hasMore, true);
  const blameWin2 = await hist.getBlame(repo, 'b.txt', undefined, { offset: 1, limit: 1 });
  assert.equal(blameWin2.lines.length, 1);
  assert.equal(blameWin2.lines[0].line, 2);
  assert.equal(blameWin2.lines[0].text, 'line two');
  assert.equal(blameWin2.hasMore, false);
  // file history
  const fh = await hist.getLog(repo, { limit: 10, path: 'a.txt', follow: true });
  assert.equal(fh.commits.length, 3);
  // file diff
  const fd = await hist.getFileDiff(repo, merge.sha, 'b.txt');
  assert.match(fd.unified, /\+feature file/);
  // search
  const sr = await hist.getLog(repo, { limit: 10, search: 'add feature' });
  assert.equal(sr.commits.length, 1);
});
