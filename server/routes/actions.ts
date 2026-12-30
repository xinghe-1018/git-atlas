import type express from 'express';
import { requireRepo } from '../git/repo.ts';
import { runAction, undoLast, getOplog, clearOplog, listActionDefs } from '../git/actions.ts';
import { actorState } from '../git/actor.ts';

function bodyOf(req: express.Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function registerActionRoutes(app: express.Express): void {
  // 动作注册表（元数据）：极简命令面板 / 专业模式快捷操作共用。
  app.get('/api/actions', async (req, res) => {
    await requireRepo(req.query.repo);
    res.json(listActionDefs());
  });

  // 统一动作执行入口：与旧 POST 路由等价，额外支持前置校验、clientRequestId 幂等与 oplog。
  app.post('/api/actions/:id', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    res.json(await runAction(repo, String(req.params.id), body));
  });

  app.get('/api/oplog', async (req, res) => {
    const repo = await requireRepo(req.query.repo);
    const raw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    res.setHeader('Cache-Control', 'no-store');
    res.json(getOplog(repo, raw));
  });

  // 撤销最近一步（或指定 opId 的步骤）：由逆向执行器按记录恢复。
  app.post('/api/oplog/undo', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    const opId = typeof body.opId === 'string' && body.opId ? body.opId : undefined;
    res.json(await undoLast(repo, { opId }));
  });

  app.delete('/api/oplog', async (req, res) => {
    const repo = typeof req.query.repo === 'string' && req.query.repo ? await requireRepo(req.query.repo) : undefined;
    res.json(clearOplog(repo));
  });

  // RepoActor 分区版本（调试/观测）。
  app.get('/api/repo/partitions', async (req, res) => {
    const repo = await requireRepo(req.query.repo);
    res.setHeader('Cache-Control', 'no-store');
    res.json(actorState(repo));
  });
}
