import type express from 'express';
import { getDefaultCatalog, stateDir } from '../git/repo.ts';
import { RepoDiscoveryService } from '../git/discovery-service.ts';
import type { RepoCatalog } from '../git/catalog.ts';
import { getRepoStatuses } from '../git/repo-statuses.ts';

export interface ReposRuntime {
  dir: string;
  catalog: RepoCatalog;
  discovery: RepoDiscoveryService;
}

let runtime: ReposRuntime | null = null;

/** 默认目录/发现服务（按 GIT_ATLAS_HOME 缓存；env 变化时重建并取消旧活动扫描）。 */
export function getReposRuntime(): ReposRuntime {
  const dir = stateDir();
  const catalog = getDefaultCatalog();
  if (!runtime || runtime.dir !== dir || runtime.catalog !== catalog) {
    if (runtime) runtime.discovery.dispose();
    runtime = { dir, catalog, discovery: new RepoDiscoveryService({ catalog }) };
  }
  return runtime;
}

/** Repository catalog / local discovery routes (canonical §6.1/6.2). */
export function registerRepoRoutes(app: express.Express): void {
  app.get('/api/repos', (_req, res) => {
    res.json(getReposRuntime().catalog.repos());
  });

  app.get('/api/repos/catalog', (req, res) => {
    const raw = req.query.refresh;
    const refresh = raw === '1' || raw === 'true';
    res.json(getReposRuntime().catalog.view(refresh));
  });

  app.post('/api/repos/pin', (req, res) => {
    const { catalog } = getReposRuntime();
    res.json({ ok: true, entry: catalog.pin(req.body?.path) });
  });

  app.post('/api/repos/unpin', (req, res) => {
    const { catalog } = getReposRuntime();
    res.json({ ok: true, entry: catalog.unpin(req.body?.path) });
  });

  app.post('/api/repos/remove-recent', (req, res) => {
    getReposRuntime().catalog.forget(req.body?.path);
    res.json({ ok: true });
  });

  app.post('/api/repos/scan', async (req, res) => {
    res.json(await getReposRuntime().discovery.start(req.body ?? {}));
  });

  app.get('/api/repos/scan/:scanId', (req, res) => {
    res.json(getReposRuntime().discovery.get(req.params.scanId));
  });

  app.delete('/api/repos/scan/:scanId', (req, res) => {
    res.json(getReposRuntime().discovery.cancel(req.params.scanId));
  });

  app.post('/api/repos/scan-roots/remove', (req, res) => {
    const { catalog } = getReposRuntime();
    res.json({ ok: true, scanRoots: catalog.removeScanRoot(req.body?.root) });
  });

  app.post('/api/repos/statuses', async (req, res) => {
    res.json(await getRepoStatuses(req.body));
  });
}
