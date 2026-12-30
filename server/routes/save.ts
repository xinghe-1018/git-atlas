import type express from 'express';
import { requireRepo } from '../git/repo.ts';
import { SaveCommand, SaveMarkerStore, UndoSaveCommand } from '../git/save-pipeline.ts';
import type { SaveInput, UndoSaveInput } from '../../shared/types.ts';

const markers = new SaveMarkerStore();
const saveCommand = new SaveCommand({ markers });
const undoCommand = new UndoSaveCommand({ markers });

function bodyOf(req: express.Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function registerSaveRoutes(app: express.Express): void {
  app.post('/api/worktree/save', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    const input: SaveInput = { ...(body as unknown as SaveInput), repo };
    res.json(await saveCommand.execute(input));
  });

  app.post('/api/worktree/undo-save', async (req, res) => {
    const body = bodyOf(req);
    const repo = await requireRepo(body.repo);
    const input: UndoSaveInput = { ...(body as unknown as UndoSaveInput), repo };
    res.json(await undoCommand.execute(input));
  });
}
