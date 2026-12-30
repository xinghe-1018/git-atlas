import type express from 'express';
import {
  getGithubStatus, importGithubRepo, listGithubRepos, loginGithub, logoutGithub,
} from '../git/github.ts';
import { getRepoInsights } from '../git/insights.ts';
import { requireRepo } from '../git/repo.ts';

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
    res.json(await getRepoInsights(repo, { fresh }));
  });
}
