import type express from 'express';
import { badRequest } from '../errors.ts';
import {
  requireRepo, openRepo, initRepo, cloneRepo, listRecent, forgetRepo, fsList, requireString, normPath,
} from '../git/repo.ts';
import {
  getWorktreeStatus, getDiff, stagePaths, unstagePaths, discardPaths, stageHunk, commitChanges,
} from '../git/worktree.ts';
import { getLog, getCommitDetail, getFileDiff, getBlame } from '../git/history.ts';
import { getJournal, clearJournal } from '../git/exec.ts';

function q(req: express.Request, key: string): string | undefined {
  const v = req.query[key];
  return typeof v === 'string' ? v : undefined;
}

function repoFromQuery(req: express.Request): Promise<string> {
  return requireRepo(q(req, 'repo'));
}

export function registerCoreRoutes(app: express.Express): void {
  // ---- repository management ----
  app.get('/api/repos', (_req, res) => {
    res.json({ recent: listRecent() });
  });

  app.post('/api/repos/open', async (req, res) => {
    const repo = await openRepo(req.body?.path);
    res.json({ repo });
  });

  app.post('/api/repos/init', async (req, res) => {
    const repo = await initRepo({ path: req.body?.path, bare: req.body?.bare, initialBranch: req.body?.initialBranch });
    res.json({ repo });
  });

  app.post('/api/repos/clone', async (req, res) => {
    const repo = await cloneRepo({ url: req.body?.url, path: req.body?.path, branch: req.body?.branch });
    res.json({ repo });
  });

  app.post('/api/repos/remove-recent', async (req, res) => {
    forgetRepo(requireString(req.body?.path, 'path'));
    res.json({ ok: true });
  });

  app.get('/api/fs/list', async (req, res) => {
    res.json(await fsList(q(req, 'path')));
  });

  // ---- repo info ----
  app.get('/api/repo/info', async (req, res) => {
    const repo = await repoFromQuery(req);
    const { repoInfo } = await import('../git/repo.ts');
    res.json(await repoInfo(repo));
  });

  // ---- working tree ----
  app.get('/api/worktree/status', async (req, res) => {
    res.json(await getWorktreeStatus(await repoFromQuery(req)));
  });

  app.get('/api/worktree/diff', async (req, res) => {
    const repo = await repoFromQuery(req);
    const p = requireString(q(req, 'path'), 'path');
    const staged = q(req, 'staged') === '1' || q(req, 'staged') === 'true';
    res.json(await getDiff(repo, p, staged));
  });

  app.post('/api/worktree/stage', async (req, res) => {
    const repo = await requireRepo(req.body?.repo);
    res.json(await stagePaths(repo, req.body?.paths));
  });

  app.post('/api/worktree/unstage', async (req, res) => {
    const repo = await requireRepo(req.body?.repo);
    res.json(await unstagePaths(repo, req.body?.paths));
  });

  app.post('/api/worktree/discard', async (req, res) => {
    const repo = await requireRepo(req.body?.repo);
    res.json(await discardPaths(repo, req.body?.paths));
  });

  app.post('/api/worktree/stage-hunk', async (req, res) => {
    const repo = await requireRepo(req.body?.repo);
    res.json(await stageHunk(repo, { path: req.body?.path, hunkIndex: req.body?.hunkIndex, staged: req.body?.staged }));
  });

  app.post('/api/worktree/commit', async (req, res) => {
    const repo = await requireRepo(req.body?.repo);
    res.json(await commitChanges(repo, req.body || {}));
  });

  // ---- history ----
  app.get('/api/history/log', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getLog(repo, {
      limit: q(req, 'limit') ? Number(q(req, 'limit')) : undefined,
      skip: q(req, 'skip') ? Number(q(req, 'skip')) : undefined,
      ref: q(req, 'ref'),
      search: q(req, 'search'),
      author: q(req, 'author'),
      path: q(req, 'path'),
    }));
  });

  app.get('/api/history/commit', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getCommitDetail(repo, requireString(q(req, 'sha'), 'sha')));
  });

  app.get('/api/history/file-diff', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getFileDiff(repo, requireString(q(req, 'sha'), 'sha'), requireString(q(req, 'path'), 'path')));
  });

  app.get('/api/history/blame', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getBlame(repo, requireString(q(req, 'path'), 'path'), q(req, 'rev')));
  });

  app.get('/api/history/file-history', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getLog(repo, {
      limit: q(req, 'limit') ? Number(q(req, 'limit')) : 50,
      path: requireString(q(req, 'path'), 'path'),
      follow: true,
      ref: undefined,
    }));
  });

  // ---- journal ----
  app.get('/api/journal', async (req, res) => {
    const repo = q(req, 'repo');
    const limit = q(req, 'limit') ? Number(q(req, 'limit')) : 200;
    const entries = getJournal(repo ? normPath(repo) : undefined, Number.isFinite(limit) ? limit : 200);
    res.json({ entries });
  });

  app.delete('/api/journal', (_req, res) => {
    clearJournal();
    res.json({ ok: true });
  });
}
