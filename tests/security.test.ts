import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { toRepoRelPath, assertRepoPath } from '../server/git/paths.ts';
import { stagePaths, getDiff, getWorktreeStatus } from '../server/git/worktree.ts';
import { cachedLoad, cacheStats, clearReadCache } from '../server/git/read-cache.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'git-atlas-sec-'));
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function initRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(TMP, prefix + '-'));
  const git = (args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Atlas Security']);
  git(['config', 'user.email', 'sec@example.com']);
  git(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n', 'utf8');
  git(['add', '--', 'a.txt']);
  git(['commit', '-m', 'base']);
  return dir;
}

test('path guard: rejects absolute, traversal, .git metadata and option-like paths', () => {
  for (const bad of ['', '.', '..', '../x', 'a/../../x', '/etc/passwd', 'C:/Windows/system32', '//server/share', '\\\\server\\share', '-x', 'a/.git/config', '.git/hooks/pre-commit', 'a/.GIT /config', 'a/b\0c', 'a\nb', 'a\rb']) {
    assert.throws(() => toRepoRelPath(bad), /无效/, JSON.stringify(bad));
  }
  assert.equal(toRepoRelPath('./a/b.txt'), 'a/b.txt');
  assert.equal(toRepoRelPath('a\\b.txt'), 'a/b.txt');
  assert.equal(toRepoRelPath('file with spaces.txt'), 'file with spaces.txt');
});

test('path guard: symlink/junction escaping the repo is rejected by stage/getDiff', async () => {
  const repo = initRepo('junction');
  const outside = fs.mkdtempSync(path.join(TMP, 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret\n', 'utf8');
  fs.symlinkSync(outside, path.join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(assertRepoPath(repo, 'link/secret.txt'), /超出仓库范围/);
  await assert.rejects(assertRepoPath(repo, 'link/new-file.txt'), /超出仓库范围/);
  await assert.rejects(stagePaths(repo, ['link/secret.txt']), /超出仓库范围|无效/);
  await assert.rejects(getDiff(repo, 'link/secret.txt', false), /超出仓库范围|无效/);
  await assert.rejects(stagePaths(repo, ['.git/hooks/pre-commit']), /无效/);
  await assert.rejects(getDiff(repo, '.git/config', false), /无效/);
  // 仓库内的普通符号链接仍可正常暂存
  fs.writeFileSync(path.join(repo, 'real.txt'), 'real\n', 'utf8');
  fs.symlinkSync(path.join(repo, 'real.txt'), path.join(repo, 'inside-link.txt'), 'file');
  const ok = await stagePaths(repo, ['inside-link.txt']);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const st = await getWorktreeStatus(repo);
  assert.ok(st.files.some((f) => f.path === 'inside-link.txt' && f.staged));
});

test('read cache: single-flight merges concurrent same-key loads and caches result', async () => {
  clearReadCache();
  const key = 'test-key-' + Date.now();
  let calls = 0;
  const load = async () => { calls += 1; await new Promise((r) => setTimeout(r, 30)); return { value: 42 }; };
  const [a, b, c] = await Promise.all([cachedLoad(key, load), cachedLoad(key, load), cachedLoad(key, load)]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { value: 42 });
  assert.deepEqual(b, { value: 42 });
  assert.deepEqual(c, { value: 42 });
  const again = await cachedLoad(key, load);
  assert.equal(calls, 1);
  assert.deepEqual(again, { value: 42 });
  const stats = cacheStats();
  assert.ok(stats.entries >= 1);
  assert.ok(stats.hits >= 1);
  assert.ok(stats.misses >= 1);
  // 失败不缓存，下次重试
  const failKey = 'fail-key-' + Date.now();
  await assert.rejects(cachedLoad(failKey, async () => { throw new Error('boom'); }), /boom/);
  const recovered = await cachedLoad(failKey, async () => 'ok');
  assert.equal(recovered, 'ok');
});

function httpReq(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: opts.method || 'GET', path: opts.path, headers: opts.headers || {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const addr = srv.address(); const port = typeof addr === 'object' && addr ? addr.port : 0; srv.close(() => resolve(port)); });
  });
}

test('server boundary: loopback Host, Origin/Sec-Fetch-Site, JSON-only writes, security headers', async () => {
  const port = await freePort();
  const home = fs.mkdtempSync(path.join(TMP, 'home-'));
  const cwd = path.resolve(import.meta.dirname, '..');
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { cwd, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GIT_ATLAS_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += String(d); });
  child.stderr.on('data', (d) => { logs += String(d); });
  try {
    let up = false;
    for (let i = 0; i < 100; i++) {
      try { const r = await httpReq(port, { path: '/api/health', headers: { Host: '127.0.0.1:' + port } }); if (r.status === 200) { up = true; break; } } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(up, 'server did not start: ' + logs.slice(0, 1200));
    const host = '127.0.0.1:' + port;
    // 正常请求 + 安全头
    const health = await httpReq(port, { path: '/api/health', headers: { Host: host } });
    assert.equal(health.status, 200);
    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
    assert.equal(JSON.parse(health.body).version, pkg.version);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');
    assert.equal(health.headers['referrer-policy'], 'no-referrer');
    assert.equal(health.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(health.headers['x-powered-by'], undefined);
    // 非 loopback Host（DNS rebinding）拒绝
    const badHost = await httpReq(port, { path: '/api/health', headers: { Host: 'evil.example' } });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).code, 'FORBIDDEN_HOST');
    // 跨站 Origin 拒绝
    const badOrigin = await httpReq(port, { path: '/api/health', headers: { Host: host, Origin: 'https://evil.example' } });
    assert.equal(badOrigin.status, 403);
    assert.equal(JSON.parse(badOrigin.body).code, 'FORBIDDEN_ORIGIN');
    // 浏览器标记跨站
    const crossSite = await httpReq(port, { path: '/api/health', headers: { Host: host, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossSite.status, 403);
    assert.equal(JSON.parse(crossSite.body).code, 'FORBIDDEN_ORIGIN');
    // 同源写请求必须 JSON
    const plain = await httpReq(port, { method: 'POST', path: '/api/repos/register', headers: { Host: host, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(plain.status, 415);
    assert.equal(JSON.parse(plain.body).code, 'UNSUPPORTED_MEDIA_TYPE');
    // 页面 CSP
    const index = await httpReq(port, { path: '/', headers: { Host: host } });
    assert.equal(index.status, 200);
    assert.match(String(index.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.match(String(index.headers['content-security-policy']), /connect-src 'self'/);
    // 缓存统计 no-store
    const cs = await httpReq(port, { path: '/api/cache/stats', headers: { Host: host } });
    assert.equal(cs.status, 200);
    assert.equal(cs.headers['cache-control'], 'no-store');
    const csBody = JSON.parse(cs.body);
    assert.equal(typeof csBody.entries, 'number');
    assert.equal(typeof csBody.hitRate, 'number');
    // API 404
    const nf = await httpReq(port, { path: '/api/does-not-exist', headers: { Host: host } });
    assert.equal(nf.status, 404);
    assert.equal(JSON.parse(nf.body).code, 'API_NOT_FOUND');
    // 合法同源 JSON 写请求可到达路由（未注册仓库返回 400 而非 403/415）
    const okJson = await httpReq(port, { method: 'POST', path: '/api/worktree/save', headers: { Host: host, 'Content-Type': 'application/json', Origin: 'http://' + host }, body: JSON.stringify({ repo: path.join(TMP, 'missing-repo') }) });
    assert.ok([400, 409].includes(okJson.status), okJson.status + ' ' + okJson.body);
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
