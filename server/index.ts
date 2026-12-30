import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { HttpError } from './errors.ts';
import { registerCoreRoutes } from './routes/core.ts';
import { registerOpsRoutes } from './routes/ops.ts';
import { registerRepoRoutes } from './routes/repos.ts';
import { registerGithubRoutes } from './routes/github.ts';
import { registerSaveRoutes } from './routes/save.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIST = path.join(ROOT, 'dist', 'web');
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' }));

// 响应 gzip：JSON / 文本超过 1KB 才压缩，零依赖（不引入 compression），保留 Express 的 ETag / 304。
const COMPRESSIBLE_TYPE = /^(application\/json|application\/javascript|text\/|image\/svg\+xml)/i;
app.use((req, res, next) => {
  if (!/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) return next();
  const origSend = res.send.bind(res);
  res.send = ((body?: unknown) => {
    try {
      const type = String(res.getHeader('Content-Type') || '');
      if (
        typeof body === 'string' &&
        body.length > 1024 &&
        !res.getHeader('Content-Encoding') &&
        res.statusCode !== 204 &&
        res.statusCode !== 304 &&
        COMPRESSIBLE_TYPE.test(type)
      ) {
        const gz = zlib.gzipSync(Buffer.from(body, 'utf8'));
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        body = gz;
      }
    } catch { /* 压缩失败时退回原文 */ }
    return origSend(body as never);
  }) as express.Response['send'];
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'git-atlas', version: '1.0.0', hasWeb: fs.existsSync(path.join(WEB_DIST, 'index.html')) });
});

registerCoreRoutes(app);
registerRepoRoutes(app);
registerGithubRoutes(app);
registerSaveRoutes(app);
registerOpsRoutes(app);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: '接口不存在', code: 'API_NOT_FOUND' });
});

// production static frontend
if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use(express.static(WEB_DIST, { index: false, maxAge: 'no-cache' }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text/plain; charset=utf-8').send('GitAtlas 前端尚未构建：请运行 pnpm build，或用 pnpm dev 启动开发模式。');
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    const { name: _name, message: _message, stack: _stack, status: _status, ...extra } = err as unknown as Record<string, unknown>;
    res.status(err.status).json({ ...extra, error: err.message });
    return;
  }
  if (err && typeof err === 'object' && (err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: '请求体不是合法的 JSON', code: 'BAD_JSON' });
    return;
  }
  const e = err as Error;
  console.error('[git-atlas] unhandled error:', e?.stack || e);
  res.status(500).json({ error: e?.message || '服务器内部错误', code: 'INTERNAL' });
});

const server = app.listen(PORT, HOST, () => {
  const hasWeb = fs.existsSync(path.join(WEB_DIST, 'index.html'));
  console.log(`[git-atlas] listening on http://${HOST}:${PORT}  (web: ${hasWeb ? 'dist/web' : 'not built'})`);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[git-atlas] 端口 ${PORT} 已被占用，请设置环境变量 PORT 或关闭占用进程。`);
    process.exit(1);
  }
  throw err;
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
}
