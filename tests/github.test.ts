import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

// 隔离：在加载 server 模块之前准备临时状态目录与测试仓库。
const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP
  || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : path.join(os.homedir(), '.git-atlas-test-tmp'));
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-github-test-'));
process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');
process.env.GIT_AUTHOR_NAME = 'Atlas Test';
process.env.GIT_AUTHOR_EMAIL = 'atlas@example.com';
process.env.GIT_COMMITTER_NAME = 'Atlas Test';
process.env.GIT_COMMITTER_EMAIL = 'atlas@example.com';

const githubAuth = await import('../server/git/github-auth.ts');
const githubMod = await import('../server/git/github.ts');
const { registerGithubRoutes } = await import('../server/routes/github.ts');
const { readGithubAuth, githubAuthConfigEnv } = githubAuth;

let seq = 0;
const servers: { close: (cb?: () => void) => void }[] = [];

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  delete process.env.GIT_ATLAS_GITHUB_API;
  delete process.env.GIT_ATLAS_GITHUB_CLONE_BASE;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeRemoteRepo(): { remotesDir: string; cloneBase: string } {
  const remotesDir = path.join(TMP, 'remotes');
  const work = path.join(TMP, `work-${++seq}`);
  fs.mkdirSync(work, { recursive: true });
  gitSync(work, ['init', '-b', 'main']);
  gitSync(work, ['config', 'user.name', 'Atlas Test']);
  gitSync(work, ['config', 'user.email', 'atlas@example.com']);
  gitSync(work, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(work, 'README.md'), '# Hello from GitHub\n', 'utf8');
  gitSync(work, ['add', '-A']);
  gitSync(work, ['commit', '-m', 'first commit']);
  const bare = path.join(remotesDir, 'octo', 'hello.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  gitSync(TMP, ['clone', '--bare', work, bare]);
  const posix = path.resolve(remotesDir).replace(/\\/g, '/');
  return { remotesDir, cloneBase: `file:///${posix.replace(/^\/+/, '')}` };
}

interface MockState { calls: { url: string; auth: string | undefined }[] }

async function startMockApi(token: string): Promise<{ url: string; state: MockState }> {
  const state: MockState = { calls: [] };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    state.calls.push({ url: req.originalUrl, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.status(401).json({ message: 'Bad credentials' });
      return;
    }
    next();
  });
  app.get('/user', (_req, res) => {
    res.json({ login: 'octo', name: 'Octo Cat', avatar_url: 'https://avatars.example/octo.png', html_url: 'https://github.com/octo' });
  });
  const repoRaw = {
    id: 42, name: 'hello', full_name: 'octo/hello', owner: { login: 'octo' }, private: false, fork: false, archived: false,
    clone_url: 'https://github.com/octo/hello.git', html_url: 'https://github.com/octo/hello', default_branch: 'main',
    description: 'demo', language: 'TypeScript', stargazers_count: 7, updated_at: '2026-12-30T10:00:00Z', pushed_at: '2026-12-30T09:00:00Z',
  };
  app.get('/user/repos', (req, res) => {
    if (req.query.page === '2') { res.json([]); return; }
    res.json([repoRaw, { ...repoRaw, id: 43, name: 'second', full_name: 'octo/second', clone_url: 'https://github.com/octo/second.git' }]);
  });
  app.get('/search/repositories', (_req, res) => {
    res.json({ total_count: 1, items: [repoRaw] });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('mock server failed');
  return { url: `http://127.0.0.1:${addr.port}`, state };
}

async function startApp(): Promise<{ url: string }> {
  const app = express();
  app.use(express.json());
  registerGithubRoutes(app);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err?.status || 500).json({ error: err?.message || 'error', code: err?.code, detail: err?.detail });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('app server failed');
  return { url: `http://127.0.0.1:${addr.port}` };
}

async function call(url: string, method: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await res.json();
  return { status: res.status, data };
}

test('github-auth: credentials file is private to state dir and env injects github.com header only', () => {
  githubAuth.clearGithubAuth();
  assert.equal(readGithubAuth(), null);
  assert.deepEqual(githubAuthConfigEnv(), {});
  const token = 'ghp_testtoken_1234567890abcdef';
  githubAuth.writeGithubAuth({ token, login: 'octo', name: 'Octo', avatarUrl: null, htmlUrl: null, savedAt: 1 });
  assert.equal(readGithubAuth()?.token, token);
  assert.equal(fs.existsSync(githubAuth.githubCredentialsFile()), true);
  assert.equal(githubAuth.githubCredentialsFile().startsWith(process.env.GIT_ATLAS_HOME as string), true);
  const env = githubAuthConfigEnv();
  // 凭据走 GIT_ASKPASS，不再放进 GIT_CONFIG_* 环境变量（钩子子进程无法继承 PAT）。
  assert.equal(typeof env.GIT_ASKPASS, 'string');
  assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(Object.values(env).some((v) => v.includes(token)), false);
  const ask = (prompt: string): string => {
    const askEnv = { ...process.env, ...env };
    if (process.platform === 'win32') {
      return execFileSync(process.env.ComSpec || 'cmd.exe', ['/c', env.GIT_ASKPASS, prompt], { env: askEnv, encoding: 'utf8' }).trim();
    }
    return execFileSync(env.GIT_ASKPASS, [prompt], { env: askEnv, encoding: 'utf8' }).trim();
  };
  assert.equal(ask("Username for 'https://github.com': "), 'x-access-token');
  assert.equal(ask("Password for 'https://x-access-token@github.com': "), token);
  assert.equal(ask("Password for 'https://example.com': "), '');
  githubAuth.clearGithubAuth();
  assert.equal(readGithubAuth(), null);
  assert.deepEqual(githubAuthConfigEnv(), {});
});

test('github routes: login/logout, repo list/search, import to folder, failure cleanup', async () => {
  githubAuth.clearGithubAuth();
  const token = 'ghp_testtoken_1234567890abcdef';
  const mock = await startMockApi(token);
  process.env.GIT_ATLAS_GITHUB_API = mock.url;
  const { cloneBase } = makeRemoteRepo();
  process.env.GIT_ATLAS_GITHUB_CLONE_BASE = cloneBase;
  const app = await startApp();

  // 1) 未登录
  let r = await call(`${app.url}/api/github/status`, 'GET');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { authenticated: false, user: null });
  r = await call(`${app.url}/api/github/repos`, 'GET');
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'GITHUB_LOGIN_REQUIRED');
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: 'octo/hello' });
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'GITHUB_LOGIN_REQUIRED');

  // 2) 令牌格式与错误令牌
  r = await call(`${app.url}/api/github/login`, 'POST', {});
  assert.equal(r.status, 400);
  r = await call(`${app.url}/api/github/login`, 'POST', { token: 'short' });
  assert.equal(r.status, 400);
  r = await call(`${app.url}/api/github/login`, 'POST', { token: 'ghp_wrongtoken_1234567890abcdef' });
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'GITHUB_AUTH');
  assert.equal(readGithubAuth(), null, '错误令牌不保存');

  // 3) 正确令牌登录：响应绝不回传令牌
  r = await call(`${app.url}/api/github/login`, 'POST', { token });
  assert.equal(r.status, 200);
  assert.equal(r.data.authenticated, true);
  assert.equal(r.data.user.login, 'octo');
  assert.equal(r.data.user.name, 'Octo Cat');
  assert.equal(JSON.stringify(r.data).includes(token), false, '登录响应不能包含令牌');
  assert.equal(readGithubAuth()?.token, token, '令牌只存在本机状态文件');
  r = await call(`${app.url}/api/github/status`, 'GET');
  assert.equal(r.data.authenticated, true);
  assert.equal(r.data.user.login, 'octo');
  assert.equal(JSON.stringify(r.data).includes(token), false);

  // 4) 列出仓库与搜索
  r = await call(`${app.url}/api/github/repos`, 'GET');
  assert.equal(r.status, 200);
  assert.equal(r.data.repos.length, 2);
  assert.equal(r.data.repos[0].fullName, 'octo/hello');
  assert.equal(r.data.repos[0].owner, 'octo');
  assert.equal(r.data.repos[0].private, false);
  assert.equal(r.data.repos[0].stars, 7);
  assert.equal(r.data.page, 1);
  assert.equal(r.data.hasMore, false);
  r = await call(`${app.url}/api/github/repos?page=2`, 'GET');
  assert.equal(r.data.repos.length, 0);
  r = await call(`${app.url}/api/github/repos?query=hello`, 'GET');
  assert.equal(r.status, 200);
  assert.equal(r.data.repos.length, 1);
  assert.equal(r.data.total, 1);
  const searchCall = mock.state.calls.find((c) => c.url.startsWith('/search/repositories'));
  assert.ok(searchCall, '有搜索请求');
  assert.equal(searchCall?.url.includes('hello%20user%3Aocto'), true, '搜索限定在已登录用户名下');

  // 5) 导入（显式目标目录）
  const importDir = path.join(TMP, 'imported', 'hello');
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: 'octo/hello', path: importDir });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.repo.path, importDir.replace(/\\/g, '\\'));
  assert.equal(r.data.repo.name, 'hello');
  assert.equal(r.data.status.clean, true);
  assert.equal(fs.readFileSync(path.join(importDir, 'README.md'), 'utf8').includes('Hello from GitHub'), true);
  const gitConfig = fs.readFileSync(path.join(importDir, '.git', 'config'), 'utf8');
  assert.equal(gitConfig.includes('AUTHORIZATION'), false, '令牌不能写进仓库 git 配置');
  assert.equal(gitConfig.includes('extraheader'), false);
  assert.equal(gitConfig.includes(token), false);

  // 6) 目标目录非空 / 名称非法：400，且不破坏已有文件
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: 'octo/hello', path: importDir });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'BAD_REQUEST');
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: '../etc/passwd', path: path.join(TMP, 'bad') });
  assert.equal(r.status, 400);
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: 'octo/hello', path: path.join(TMP, 'x'), branch: '--upload-pack=evil' });
  assert.equal(r.status, 400);

  // 7) 仓库不存在：422 + 新建的失败目录被清理 + 错误中无令牌
  const failDir = path.join(TMP, 'imported', 'missing');
  r = await call(`${app.url}/api/github/import`, 'POST', { fullName: 'octo/missing', path: failDir });
  assert.equal(r.status, 422);
  assert.equal(r.data.code, 'GITHUB_IMPORT_FAILED');
  assert.equal(fs.existsSync(failDir), false, '克隆失败后清理空目标目录');
  assert.equal(JSON.stringify(r.data).includes(token), false);

  // 8) 退出登录
  r = await call(`${app.url}/api/github/logout`, 'POST');
  assert.equal(r.status, 200);
  assert.equal(r.data.authenticated, false);
  assert.equal(readGithubAuth(), null);
  r = await call(`${app.url}/api/github/repos`, 'GET');
  assert.equal(r.status, 401);
  assert.equal(githubMod.getGithubStatus().authenticated, false);
});