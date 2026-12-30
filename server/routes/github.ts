import type express from 'express';
import { createHash } from 'node:crypto';
import {
  getGithubStatus, importGithubRepo, listGithubRepos, loginGithub, logoutGithub,
} from '../git/github.ts';
import { getRepoInsights } from '../git/insights.ts';
import { requireRepo } from '../git/repo.ts';

function insightsEtag(payload: Awaited<ReturnType<typeof getRepoInsights>>): string {
  const { cached: _cached, stale: _stale, fetchedAt: _fetchedAt, ...stable } = payload;
  // warnings 由并发 section 按完成顺序追加；排序后再哈希，保证同一组 warning 得到同一 ETag。
  const normalized = { ...stable, warnings: [...stable.warnings].sort() };
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 32);
  return `"${digest}"`;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw.split(',').some((part) => {
    const tag = part.trim();
    if (tag === '*') return true;
    return tag.replace(/^W\//, '') === etag;
  });
}

/** GitHub 登录、列出我的仓库、直接导入（克隆）仓库。 */
export function registerGithubRoutes(app: express.Express): void {
  app.get('/api/github/status', (_req, res) => {
    res.json(getGithubStatus());
  });

  app.post('/api/github/login', async (req, res) => {
    res.json(await loginGithub({ token: req.body?.token }));
  });

  app.post('/api/github/logout', (_req, res) => {
    res.json(logoutGithub());
  });

  app.get('/api/github/repos', async (req, res) => {
    const query = typeof req.query.query === 'string' ? req.query.query : undefined;
    const page = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    res.json(await listGithubRepos({ query, page }));
  });

  app.post('/api/github/import', async (req, res) => {
    res.json(await importGithubRepo({
      fullName: req.body?.fullName,
      path: req.body?.path,
      branch: req.body?.branch,
    }));
  });

  // 项目数据：本地 git 统计 + GitHub API 统计（本地缓存 60 秒，fresh=1 绕过缓存）。
  app.get('/api/github/insights', async (req, res) => {
    const repo = await requireRepo(req.query.repo);
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const payload = await getRepoInsights(repo, { fresh });
    const etag = insightsEtag(payload);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(JSON.stringify(payload));
  });
}
