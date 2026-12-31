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
import { registerEventRoutes } from './routes/events.ts';
import { registerActionRoutes } from './routes/actions.ts';
import { cacheStats } from './git/read-cache.ts';
import { disposeAllCatFilePools } from './git/catfile.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIST = path.join(ROOT, 'dist', 'web');
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';
function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const VERSION = readPackageVersion();

const app = express();
app.disable('x-powered-by');

// ---- 本地服务访问边界：只接受 loopback Host，拒绝跨站 Origin 的写请求（防 DNS rebinding / CSRF）。----
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    const u = new URL('http://' + hostHeader);
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}
function isLocalHostname(host: string | null): boolean {
  if (!host) return false;
  return LOCAL_HOSTNAMES.has(host) || host === '[::1]';
}
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const host = hostnameOf(req.headers.host);
  if (!isLocalHostname(host)) {
    res.status(403).json({ error: '只允许从本机访问', code: 'FORBIDDEN_HOST' });
    return;
  }
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') {
    res.status(403).json({ error: '拒绝跨站请求', code: 'FORBIDDEN_ORIGIN' });
    return;
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (origin && origin !== 'null') {
    let originHost: string | null = null;
    try { originHost = new URL(origin).hostname.toLowerCase(); } catch { originHost = null; }
    if (!isLocalHostname(originHost)) {
      res.status(403).json({ error: '拒绝跨站请求', code: 'FORBIDDEN_ORIGIN' });
      return;
    }
  }
  next();
});
app.use(express.json({ limit: '8mb' }));

app.use((req, res, next) => {
  // 页面安全策略：仅允许同源脚本/连接与字体样式源；其余资源一律禁止。
  if (req.path === '/' || (!req.path.startsWith('/api/') && !path.extname(req.path))) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
  }
  // /api 写请求必须是 JSON（浏览器跨站表单无法伪造 application/json，与 Origin 校验互为兜底）。
  if (req.path.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (req.method !== 'DELETE' && !ct.startsWith('application/json')) {
      res.status(415).json({ error: '请求体必须是 JSON', code: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }
  }
  next();
});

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
  res.json({ ok: true, name: 'git-atlas', version: VERSION, hasWeb: fs.existsSync(path.join(WEB_DIST, 'index.html')) });
});
app.get('/api/cache/stats', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(cacheStats());
});

registerCoreRoutes(app);
registerRepoRoutes(app);
registerGithubRoutes(app);
registerSaveRoutes(app);
registerOpsRoutes(app);
registerEventRoutes(app);
registerActionRoutes(app);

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
  res.status(500).json({ error: '服务器内部错误', code: 'INTERNAL' });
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
  process.on(sig, () => {
    void disposeAllCatFilePools().finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    });
  });
}
