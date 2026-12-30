import type express from 'express';
import { requireRepo } from '../git/repo.ts';
import * as ops from '../git/ops.ts';
import { runAction } from '../git/actions.ts';
import { compareRefs, compareFile, grepHistory } from '../git/compare.ts';
import { getSigningInfo, setSigningInfo } from '../git/signing.ts';
import { getBlob } from '../git/history.ts';
import { projectCompare } from '../git/project-compare.ts';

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

/** 旧 POST 路由全部委托统一 Action Registry：同一把 FIFO 锁 + 前置校验 + 幂等 + oplog/撤销。 */
async function act(req: express.Request, actionId: string): Promise<unknown> {
  const { repo, body } = await postRepo(req);
  return runAction(repo, actionId, body);
}

export function registerOpsRoutes(app: express.Express): void {
  // ---------- branches ----------
  app.get('/api/branches/list', async (req, res) => { res.json(await ops.listBranches(await getRepo(req))); });
  app.post('/api/branches/create', async (req, res) => { res.json(await act(req, 'branch-create')); });
  app.post('/api/branches/checkout', async (req, res) => { res.json(await act(req, 'branch-checkout')); });
  app.post('/api/branches/delete', async (req, res) => { res.json(await act(req, 'branch-delete')); });
  app.post('/api/branches/rename', async (req, res) => { res.json(await act(req, 'branch-rename')); });
  app.post('/api/branches/merge', async (req, res) => { res.json(await act(req, 'branch-merge')); });
  app.post('/api/branches/rebase', async (req, res) => { res.json(await act(req, 'branch-rebase')); });
  app.post('/api/branches/cherry-pick', async (req, res) => { res.json(await act(req, 'branch-cherry-pick')); });
  app.post('/api/branches/reset', async (req, res) => { res.json(await act(req, 'branch-reset')); });
  app.post('/api/branches/revert', async (req, res) => { res.json(await act(req, 'branch-revert')); });

  // ---------- in-progress operations ----------
  app.post('/api/ops/continue', async (req, res) => { res.json(await act(req, 'ops-continue')); });
  app.post('/api/ops/abort', async (req, res) => { res.json(await act(req, 'ops-abort')); });
  app.post('/api/ops/skip', async (req, res) => { res.json(await act(req, 'ops-skip')); });

  // ---------- remotes ----------
  app.get('/api/remotes/list', async (req, res) => { res.json(await ops.listRemotes(await getRepo(req))); });
  app.post('/api/remotes/add', async (req, res) => { res.json(await act(req, 'remote-add')); });
  app.post('/api/remotes/remove', async (req, res) => { res.json(await act(req, 'remote-remove')); });
  app.post('/api/remotes/rename', async (req, res) => { res.json(await act(req, 'remote-rename')); });
  app.post('/api/remotes/set-url', async (req, res) => { res.json(await act(req, 'remote-set-url')); });
  app.post('/api/remotes/fetch', async (req, res) => { res.json(await act(req, 'remote-fetch')); });
  app.post('/api/remotes/pull', async (req, res) => { res.json(await act(req, 'remote-pull')); });
  app.post('/api/remotes/push', async (req, res) => { res.json(await act(req, 'remote-push')); });

  // ---------- tags ----------
  app.get('/api/tags/list', async (req, res) => { res.json(await ops.listTags(await getRepo(req))); });
  app.post('/api/tags/create', async (req, res) => { res.json(await act(req, 'tag-create')); });
  app.post('/api/tags/delete', async (req, res) => { res.json(await act(req, 'tag-delete')); });
  app.post('/api/tags/push', async (req, res) => { res.json(await act(req, 'tag-push')); });

  // ---------- stash ----------
  app.get('/api/stash/list', async (req, res) => { res.json(await ops.listStashes(await getRepo(req))); });
  app.get('/api/stash/show', async (req, res) => { res.json(await ops.stashShow(await getRepo(req), { index: req.query.index })); });
  app.post('/api/stash/push', async (req, res) => { res.json(await act(req, 'stash-push')); });
  app.post('/api/stash/apply', async (req, res) => { res.json(await act(req, 'stash-apply')); });
  app.post('/api/stash/drop', async (req, res) => { res.json(await act(req, 'stash-drop')); });

  // ---------- conflicts ----------
  app.get('/api/conflicts/list', async (req, res) => { res.json(await ops.listConflicts(await getRepo(req))); });
  app.get('/api/conflicts/file', async (req, res) => { res.json(await ops.conflictFile(await getRepo(req), req.query.path)); });
  app.post('/api/conflicts/resolve', async (req, res) => { res.json(await act(req, 'conflict-resolve')); });
  app.post('/api/conflicts/mark-resolved', async (req, res) => { res.json(await act(req, 'conflict-mark-resolved')); });

  // ---------- advanced: interactive rebase ----------
  app.get('/api/advanced/rebase-plan', async (req, res) => { res.json(await ops.rebasePlan(await getRepo(req), req.query.base)); });
  app.post('/api/advanced/rebase-interactive', async (req, res) => { res.json(await act(req, 'rebase-interactive')); });

  // ---------- advanced: worktrees ----------
  app.get('/api/worktrees', async (req, res) => { res.json(await ops.listWorktrees(await getRepo(req))); });
  app.post('/api/worktrees/add', async (req, res) => { res.json(await act(req, 'worktree-add')); });
  app.post('/api/worktrees/remove', async (req, res) => { res.json(await act(req, 'worktree-remove')); });
  app.post('/api/worktrees/prune', async (req, res) => { res.json(await act(req, 'worktree-prune')); });

  // ---------- advanced: submodules ----------
  app.get('/api/submodules', async (req, res) => { res.json(await ops.listSubmodules(await getRepo(req))); });
  app.post('/api/submodules/update', async (req, res) => { res.json(await act(req, 'submodule-update')); });
  app.post('/api/submodules/sync', async (req, res) => { res.json(await act(req, 'submodule-sync')); });
  app.post('/api/submodules/add', async (req, res) => { res.json(await act(req, 'submodule-add')); });

  // ---------- advanced: bisect ----------
  app.get('/api/bisect', async (req, res) => { res.json(await ops.getBisectState(await getRepo(req))); });
  app.post('/api/bisect/start', async (req, res) => { res.json(await act(req, 'bisect-start')); });
  app.post('/api/bisect/mark', async (req, res) => { res.json(await act(req, 'bisect-mark')); });
  app.post('/api/bisect/reset', async (req, res) => { res.json(await act(req, 'bisect-reset')); });

  // ---------- advanced: clean ----------
  app.get('/api/advanced/clean-preview', async (req, res) => {
    const repo = await getRepo(req);
    const raw = String(req.query.includeIgnored ?? '');
    res.json(await ops.cleanPreview(repo, raw === '1' || raw === 'true'));
  });
  app.post('/api/advanced/clean', async (req, res) => { res.json(await act(req, 'clean')); });

  // ---------- project compare (local vs cloud) ----------
  app.get('/api/project-compare', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await projectCompare(repo, { remote: req.query.remote, branch: req.query.branch, fetch: req.query.fetch }));
  });

  // ---------- reflog ----------
  app.get('/api/reflog', async (req, res) => { res.json(await ops.listReflog(await getRepo(req), { limit: req.query.limit })); });

  // ---------- history: compare / grep / blob ----------
  app.get('/api/history/compare', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await compareRefs(repo, { base: req.query.base, head: req.query.head, mode: req.query.mode }));
  });
  app.get('/api/history/compare-file', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await compareFile(repo, { base: req.query.base, head: req.query.head, path: req.query.path, mode: req.query.mode }));
  });
  app.get('/api/history/grep', async (req, res) => {
    const repo = await getRepo(req);
    res.json(await grepHistory(repo, { q: req.query.q, query: req.query.query, ref: req.query.ref }));
  });
  app.get('/api/history/blob', async (req, res) => {
    const repo = await getRepo(req);
    const blob = await getBlob(repo, req.query.sha, req.query.path);
    res.setHeader('Content-Type', blob.contentType);
    res.setHeader('Content-Length', String(blob.data.length));
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.end(blob.data);
  });

  // ---------- worktree: line-level staging / restore file ----------
  app.post('/api/worktree/stage-lines', async (req, res) => { res.json(await act(req, 'stage-lines')); });
  app.post('/api/worktree/restore-file', async (req, res) => { res.json(await act(req, 'restore-file')); });

  // ---------- signing ----------
  app.get('/api/repo/signing', async (req, res) => { res.json(await getSigningInfo(await getRepo(req))); });
  app.post('/api/repo/signing', async (req, res) => {
    const { repo, body } = await postRepo(req);
    res.json(await setSigningInfo(repo, body));
  });
}
