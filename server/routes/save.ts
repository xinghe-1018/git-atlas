import type express from 'express';
import { requireRepo } from '../git/repo.ts';
import { runAction } from '../git/actions.ts';

function bodyOf(req: express.Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function registerSaveRoutes(app: express.Express): void {
  // 保存/撤销保存与其它动作共用同一把每仓库 FIFO 锁与 oplog（SaveCommand 内部 lock:false，由 runAction 持锁）。
  app.post('/api/worktree/save', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    res.json(await runAction(repo, 'save', body));
  });

  app.post('/api/worktree/undo-save', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    res.json(await runAction(repo, 'undo-save', body));
  });
}
