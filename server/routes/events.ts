import type { Express, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { requireRepo } from '../git/repo.ts';
import { resolveRepoPaths } from '../git/repo-paths.ts';
import { actorState, noteWatcherEvent } from '../git/actor.ts';

/**
 * GET /api/events?repo=... —— 仓库变更事件流（SSE）。
 * 监听工作树与 .git 的文件变化，防抖后推送 change 事件；前端收到后刷新快照，
 * 12s 轮询保留为 SSE 断开时的兜底。
 */
export function registerEventRoutes(app: Express): void {
  app.get('/api/events', async (req: Request, res: Response) => {
    const repo = await requireRepo(req.query.repo);
    const paths = resolveRepoPaths(repo);
    if (!paths) {
      res.status(400).json({ error: '不是有效的 Git 仓库', code: 'BAD_REQUEST' });
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': connected\n\n');

    let closed = false;
    let debounce: NodeJS.Timeout | null = null;
    let lastSent = 0;
    let pending = false;
    const sendChange = () => {
      if (closed) return;
      const now = Date.now();
      // 写操作会连续触发多次文件事件；最多每 250ms 推送一次，保证一次操作只刷新一轮。
      if (now - lastSent < 250) {
        pending = true;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => { pending = false; sendChange(); }, 250 - (now - lastSent));
        return;
      }
      lastSent = now;
      noteWatcherEvent(repo);
      const actor = actorState(repo);
      res.write(`event: change\ndata: {"at":${now},"version":"${actor.version}","partitions":${JSON.stringify(actor.partitions)},"watcherEvents":${actor.watcherEvents}}\n\n`);
    };
    const onChange = (_event: string, filename: string | Buffer | null) => {
      if (closed) return;
      const rel = String(filename ?? '').replace(/\\/g, '/');
      // 对象库与锁文件是内部高频写入，不触发刷新；引用、HEAD、index、工作树文件都算。
      if (rel.startsWith('.git/objects/') || rel.endsWith('.lock') || rel.startsWith('.git/logs/')) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(sendChange, 180);
    };
    const watchers: fs.FSWatcher[] = [];
    try {
      watchers.push(fs.watch(paths.top, { recursive: true, persistent: false }, onChange));
    } catch {
      try { watchers.push(fs.watch(paths.top, { persistent: false }, onChange)); } catch { /* ignore */ }
    }
    // 非 Windows 平台 recursive 不可用或未覆盖 .git 时，补一个 .git 目录监听。
    if (process.platform !== 'win32') {
      try { watchers.push(fs.watch(paths.gitDir, { persistent: false }, onChange)); } catch { /* ignore */ }
    }
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, 20000);
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (debounce) clearTimeout(debounce);
      clearInterval(heartbeat);
      for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('error', cleanup);
  });
}
