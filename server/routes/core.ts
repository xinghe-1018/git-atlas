import type express from 'express';
import path from 'node:path';
import { HttpError, badRequest } from '../errors.ts';
import {
  requireRepo, openRepoWithStatus, initRepo, cloneRepo, fsList, requireString, normPath, repoInfo,
} from '../git/repo.ts';
import { getWorktreeStatus, getDiff } from '../git/worktree.ts';
import { getLog, getCommitDetail, getFileDiff, getBlame } from '../git/history.ts';
import { getJournal, getJournalEntry, clearJournal } from '../git/exec.ts';
import { getSnapshot } from '../git/session.ts';
import { runAction } from '../git/actions.ts';
import { getIdentity, setIdentity } from '../git/identity.ts';
import { readRepoFile, writeRepoFile, listRepoFiles } from '../git/workspace-fs.ts';
import { openRepoExternal } from '../git/external-open.ts';
import { getLfsInfo, pullLfs } from '../git/lfs.ts';
import type { JournalEntry, JournalSummaryEntry } from '../../shared/types.ts';

const JOURNAL_SUMMARY_OUTPUT = 200;

function summarizeJournalEntry(e: JournalEntry): JournalSummaryEntry {
  let truncated = false;
  const clip = (s: string): string | undefined => {
    if (!s) return undefined;
    if (s.length > JOURNAL_SUMMARY_OUTPUT) {
      truncated = true;
      return s.slice(0, JOURNAL_SUMMARY_OUTPUT) + '…';
    }
    return s;
  };
  const stdout = clip(e.stdout);
  const stderr = clip(e.stderr);
  return {
    id: e.id,
    time: e.time,
    repo: path.basename(e.repo),
    command: e.command,
    mutating: e.mutating,
    exitCode: e.exitCode,
    durationMs: e.durationMs,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
    truncated,
  };
}

function q(req: express.Request, key: string): string | undefined {
  const v = req.query[key];
  return typeof v === 'string' ? v : undefined;
}

function repoFromQuery(req: express.Request): Promise<string> {
  return requireRepo(q(req, 'repo'));
}

function bodyObject(req: express.Request): Record<string, unknown> {
  const b = req.body;
  if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, unknown>;
  return {};
}

export function registerCoreRoutes(app: express.Express): void {
  // ---- repository management (catalog/pin/remove-recent live in routes/repos.ts) ----
  app.post('/api/repos/open', async (req, res) => {
    const { repo, status } = await openRepoWithStatus(req.body?.path);
    res.json({ repo, status });
  });

  app.post('/api/repos/init', async (req, res) => {
    const repo = await initRepo({ path: req.body?.path, bare: req.body?.bare, initialBranch: req.body?.initialBranch });
    res.json({ repo, status: await getSnapshot(repo.path) });
  });

  app.post('/api/repos/clone', async (req, res) => {
    const repo = await cloneRepo({ url: req.body?.url, path: req.body?.path, branch: req.body?.branch });
    res.json({ repo, status: await getSnapshot(repo.path) });
  });

  app.get('/api/fs/list', async (req, res) => {
    res.json(await fsList(q(req, 'path')));
  });

  // ---- repo info ----
  app.get('/api/repo/info', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await repoInfo(repo));
  });

  // ---- 单请求首屏快照：状态 + 仓库信息 + 内容指纹 ----
  app.get('/api/repo/snapshot', async (req, res) => {
    const repo = await repoFromQuery(req);
    const fresh = q(req, 'fresh') === '1' || q(req, 'fresh') === 'true';
    // fresh=1 只强制重跑 status（刷新按钮）；元数据仍走缓存，外部引用变更由状态签名失效。
    res.json(await getSnapshot(repo, { freshStatus: fresh }));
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
    res.json(await runAction(await requireRepo(req.body?.repo), 'stage', req.body || {}));
  });

  app.post('/api/worktree/unstage', async (req, res) => {
    res.json(await runAction(await requireRepo(req.body?.repo), 'unstage', req.body || {}));
  });

  app.post('/api/worktree/discard', async (req, res) => {
    res.json(await runAction(await requireRepo(req.body?.repo), 'discard', req.body || {}));
  });

  app.post('/api/worktree/stage-hunk', async (req, res) => {
    res.json(await runAction(await requireRepo(req.body?.repo), 'stage-hunk', req.body || {}));
  });

  app.post('/api/worktree/commit', async (req, res) => {
    res.json(await runAction(await requireRepo(req.body?.repo), 'commit', req.body || {}));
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
      before: q(req, 'before'),
    }));
  });

  app.get('/api/history/commit', async (req, res) => {
    const repo = await repoFromQuery(req);
    const patch = q(req, 'patch') === '1' || q(req, 'patch') === 'true';
    res.json(await getCommitDetail(repo, requireString(q(req, 'sha'), 'sha'), { patch }));
  });

  app.get('/api/history/file-diff', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getFileDiff(repo, requireString(q(req, 'sha'), 'sha'), requireString(q(req, 'path'), 'path')));
  });

  app.get('/api/history/blame', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getBlame(repo, requireString(q(req, 'path'), 'path'), q(req, 'rev'), {
      offset: q(req, 'offset') !== undefined ? Number(q(req, 'offset')) : undefined,
      limit: q(req, 'limit') !== undefined ? Number(q(req, 'limit')) : undefined,
    }));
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
    const full = q(req, 'full') === '1' || q(req, 'full') === 'true';
    const entries = getJournal(repo ? normPath(repo) : undefined, Number.isFinite(limit) ? limit : 200);
    res.json({ entries: full ? entries : entries.map(summarizeJournalEntry) });
  });

  app.get('/api/journal/entry', async (req, res) => {
    const raw = q(req, 'id');
    const id = raw ? Number(raw) : NaN;
    if (!Number.isInteger(id)) throw badRequest('缺少参数 id');
    const entry = getJournalEntry(id);
    if (!entry) throw new HttpError(404, '日志条目不存在或已被清理', { code: 'JOURNAL_ENTRY_MISSING' });
    res.json({ entry });
  });

  app.delete('/api/journal', (_req, res) => {
    clearJournal();
    res.json({ ok: true });
  });

  // ---- identity (repo/global git user.name + user.email) ----
  app.get('/api/settings/identity', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getIdentity(repo));
  });

  app.post('/api/settings/identity', async (req, res) => {
    const body = bodyObject(req);
    const repo = await requireRepo(body.repo);
    res.json(await setIdentity(repo, body));
  });

  // ---- workspace files (safe read/write + path listing for quick open) ----
  app.get('/api/fs/read', async (req, res) => {
    const repo = await repoFromQuery(req);
    const p = q(req, 'path');
    if (typeof p !== 'string' || p.length === 0) throw badRequest('缺少参数 path');
    res.json(await readRepoFile(repo, p));
  });

  app.get('/api/fs/files', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json({ files: await listRepoFiles(repo) });
  });

  app.post('/api/fs/write', async (req, res) => {
    const body = bodyObject(req);
    const repo = await requireRepo(body.repo);
    if (typeof body.path !== 'string' || body.path.length === 0) throw badRequest('缺少参数 path');
    if (typeof body.content !== 'string') throw badRequest('content 必须是字符串');
    if (body.create !== undefined && typeof body.create !== 'boolean') throw badRequest('create 必须是布尔值');
    res.json(await writeRepoFile(repo, body.path, body.content, body.create === true));
  });

  // ---- open in explorer / editor ----
  app.post('/api/repo/open-external', async (req, res) => {
    const body = bodyObject(req);
    const repo = await requireRepo(body.repo);
    res.json(await openRepoExternal(repo, { path: body.path, target: body.target }));
  });

  // ---- Git LFS status + pull ----
  app.get('/api/lfs', async (req, res) => {
    const repo = await repoFromQuery(req);
    res.json(await getLfsInfo(repo));
  });

  app.post('/api/lfs/pull', async (req, res) => {
    const body = bodyObject(req);
    const repo = await requireRepo(body.repo);
    res.json(await pullLfs(repo));
  });
}
