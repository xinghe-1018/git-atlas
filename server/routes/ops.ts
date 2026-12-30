import type express from 'express';
import { requireRepo } from '../git/repo.ts';
import * as ops from '../git/ops.ts';
import { withRepoLock } from '../git/save-pipeline.ts';

/** 所有写操作共用每仓库一把 FIFO 锁（与保存/撤销同一把），避免并发写坏 index/HEAD。 */
function write<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  return withRepoLock(repo, fn);
}

function postBody(req: express.Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

async function getRepo(req: express.Request): Promise<string> {
  return requireRepo(req.query.repo);
}

async function postRepo(req: express.Request): Promise<{ repo: string; body: Record<string, unknown> }> {
  const body = postBody(req);
  const repo = await requireRepo(body.repo);
  return { repo, body };
}

export function registerOpsRoutes(app: express.Express): void {
  // ---------- branches ----------
  app.get('/api/branches/list', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listBranches(repo));
  });
  app.post('/api/branches/create', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.createBranch(repo, body)));
  });
  app.post('/api/branches/checkout', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.checkoutBranch(repo, body)));
  });
  app.post('/api/branches/delete', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.deleteBranch(repo, body)));
  });
  app.post('/api/branches/rename', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.renameBranch(repo, body)));
  });
  app.post('/api/branches/merge', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.mergeBranch(repo, body)));
  });
  app.post('/api/branches/rebase', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.rebaseBranch(repo, body)));
  });
  app.post('/api/branches/cherry-pick', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.cherryPick(repo, body)));
  });
  app.post('/api/branches/reset', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.resetBranch(repo, body)));
  });
  app.post('/api/branches/revert', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.revertCommit(repo, body)));
  });

  // ---------- in-progress operations ----------
  app.post('/api/ops/continue', async (req, res) => {
    const { repo } = await postRepo(req);
    res.json(await write(repo, () => ops.controlOperation(repo, 'continue')));
  });
  app.post('/api/ops/abort', async (req, res) => {
    const { repo } = await postRepo(req);
    res.json(await write(repo, () => ops.controlOperation(repo, 'abort')));
  });
  app.post('/api/ops/skip', async (req, res) => {
    const { repo } = await postRepo(req);
    res.json(await write(repo, () => ops.controlOperation(repo, 'skip')));
  });

  // ---------- remotes ----------
  app.get('/api/remotes/list', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listRemotes(repo));
  });
  app.post('/api/remotes/add', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.addRemote(repo, body)));
  });
  app.post('/api/remotes/remove', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.removeRemote(repo, body)));
  });
  app.post('/api/remotes/rename', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.renameRemote(repo, body)));
  });
  app.post('/api/remotes/set-url', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.setRemoteUrl(repo, body)));
  });
  app.post('/api/remotes/fetch', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.fetchRemote(repo, body)));
  });
  app.post('/api/remotes/pull', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.pullRemote(repo, body)));
  });
  app.post('/api/remotes/push', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.pushRemote(repo, body)));
  });

  // ---------- tags ----------
  app.get('/api/tags/list', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listTags(repo));
  });
  app.post('/api/tags/create', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.createTag(repo, body)));
  });
  app.post('/api/tags/delete', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.deleteTag(repo, body)));
  });
  app.post('/api/tags/push', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.pushTag(repo, body)));
  });

  // ---------- stash ----------
  app.get('/api/stash/list', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listStashes(repo));
  });
  app.get('/api/stash/show', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.stashShow(repo, { index: req.query.index }));
  });
  app.post('/api/stash/push', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.stashPush(repo, body)));
  });
  app.post('/api/stash/apply', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.stashApply(repo, body)));
  });
  app.post('/api/stash/drop', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.stashDrop(repo, body)));
  });

  // ---------- conflicts ----------
  app.get('/api/conflicts/list', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listConflicts(repo));
  });
  app.get('/api/conflicts/file', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.conflictFile(repo, req.query.path));
  });
  app.post('/api/conflicts/resolve', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.resolveConflict(repo, body)));
  });
  app.post('/api/conflicts/mark-resolved', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.markResolved(repo, body)));
  });

  // ---------- advanced: interactive rebase ----------
  app.get('/api/advanced/rebase-plan', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.rebasePlan(repo, req.query.base));
  });
  app.post('/api/advanced/rebase-interactive', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.rebaseInteractive(repo, body)));
  });

  // ---------- advanced: worktrees ----------
  app.get('/api/worktrees', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listWorktrees(repo));
  });
  app.post('/api/worktrees/add', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.addWorktree(repo, body)));
  });
  app.post('/api/worktrees/remove', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.removeWorktree(repo, body)));
  });
  app.post('/api/worktrees/prune', async (req, res) => {
    const { repo } = await postRepo(req);
    res.json(await write(repo, () => ops.pruneWorktrees(repo)));
  });

  // ---------- advanced: submodules ----------
  app.get('/api/submodules', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listSubmodules(repo));
  });
  app.post('/api/submodules/update', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.updateSubmodules(repo, body)));
  });
  app.post('/api/submodules/sync', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.syncSubmodules(repo, body)));
  });
  app.post('/api/submodules/add', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.addSubmodule(repo, body)));
  });

  // ---------- advanced: bisect ----------
  app.get('/api/bisect', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.getBisectState(repo));
  });
  app.post('/api/bisect/start', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.startBisect(repo, body)));
  });
  app.post('/api/bisect/mark', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.markBisect(repo, body)));
  });
  app.post('/api/bisect/reset', async (req, res) => {
    const { repo } = await postRepo(req);
    res.json(await write(repo, () => ops.resetBisect(repo)));
  });

  // ---------- advanced: clean ----------
  app.get('/api/advanced/clean-preview', async (req, res) => {
    const repo = await getRepo(req);
    const raw = String(req.query.includeIgnored ?? '');
    res.json(await ops.cleanPreview(repo, raw === '1' || raw === 'true'));
  });
  app.post('/api/advanced/clean', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await write(repo, () => ops.cleanUntracked(repo, body)));
  });

  // ---------- reflog ----------
  app.get('/api/reflog', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await ops.listReflog(repo, { limit: req.query.limit }));
  });
}