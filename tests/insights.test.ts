import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';

const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP || path.join(os.homedir(), '.git-atlas-test-tmp');
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-insights-test-'));
process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');
process.env.GIT_AUTHOR_NAME = 'Atlas Test';
process.env.GIT_AUTHOR_EMAIL = 'atlas@example.com';
process.env.GIT_COMMITTER_NAME = 'Atlas Test';
process.env.GIT_COMMITTER_EMAIL = 'atlas@example.com';

const { parseGithubRemote, parseLocalWeeklyLog, parseNpmManifest, parseNpmRegistryLatest, npmRepoIdentity, getRepoInsights, clearInsightsCache } = await import('../server/git/insights.ts');
const { writeGithubAuth, clearGithubAuth } = await import('../server/git/github-auth.ts');
const { registerGithubRoutes } = await import('../server/routes/github.ts');
const { rememberRepo } = await import('../server/git/repo.ts');

let apiServer: import('node:http').Server | null = null;
const apiState = {
  failRepo: false, failLanguages: false, delayMs: 0,
  repoCalls: 0, openIssuesCalls: 0, activeApi: 0, maxActiveApi: 0,
};
const npmState = { calls: 0, fail: false, missing: false, missingNames: new Set<string>(), days: 30, lastPackage: '' };
const registryState = { calls: 0, fail: false, packages: new Map<string, { version?: string; repository?: string | { url?: string } }>() };

after(() => {
  apiServer?.close();
  clearGithubAuth();
  delete process.env.GIT_ATLAS_GITHUB_API;
  delete process.env.GIT_ATLAS_NPM_API;
  delete process.env.GIT_ATLAS_NPM_REGISTRY;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeRepo(remoteUrl: string): string {
  const dir = fs.mkdtempSync(path.join(TMP, 'repo-'));
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Atlas Test']);
  gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'index.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'first commit']);
  gitSync(dir, ['checkout', '-b', 'feature/stats']);
  fs.appendFileSync(path.join(dir, 'index.ts'), 'const c = 3;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'extra.py'), 'print("hi")\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'add stats helper']);
  gitSync(dir, ['-c', 'tag.gpgSign=false', 'tag', '-a', 'v1.0', '-m', 'v1.0']);
  gitSync(dir, ['checkout', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Hello\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'docs: add readme']);
  if (remoteUrl) gitSync(dir, ['remote', 'add', 'origin', remoteUrl]);
  return dir;
}

function addPackageJson(dir: string, pkg: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'chore: add package.json']);
}

function addManifestJson(dir: string, manifest: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'chore: add manifest.json']);
}

async function startMockApi(): Promise<void> {
  const app = express();
  app.use((_req, res, next) => {
    // npm 探测与 GitHub 请求现在并行；这里的并发计数只衡量 GitHub API（/repos/*），不把 npm 请求算进去。
    const tracked = !_req.path.startsWith('/downloads/') && !_req.path.startsWith('/registry/');
    if (tracked) {
      apiState.activeApi += 1;
      apiState.maxActiveApi = Math.max(apiState.maxActiveApi, apiState.activeApi);
      let released = false;
      const release = () => { if (!released) { released = true; apiState.activeApi -= 1; } };
      res.on('finish', release);
      res.on('close', release);
    }
    if (apiState.delayMs > 0) setTimeout(next, apiState.delayMs);
    else next();
  });
  app.use((req, res, next) => {
    // 与真实 GitHub 一致：公共仓库允许匿名读取；带了无效令牌才拒绝。
    const auth = req.headers.authorization;
    if (auth !== undefined && auth !== 'Bearer test-token') { res.status(401).json({ message: 'Bad credentials' }); return; }
    next();
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const weekA = Math.floor((nowSec - 7 * 86400) / 604800) * 604800;
  const weekB = Math.floor((nowSec - 14 * 86400) / 604800) * 604800;
  const repoRaw = {
    full_name: 'octo/hello', name: 'hello', owner: { login: 'octo' }, html_url: 'https://github.com/octo/hello',
    description: 'Hello world', homepage: 'https://hello.example', private: false, fork: false, archived: false,
    visibility: 'public', default_branch: 'main', language: 'TypeScript', license: { spdx_id: 'MIT', name: 'MIT License' },
    topics: ['git', 'visualization'], stargazers_count: 5, forks_count: 2, subscribers_count: 3, watchers_count: 5,
    open_issues_count: 7, size: 128, created_at: '2023-01-02T03:04:05Z', updated_at: '2026-01-02T03:04:05Z', pushed_at: '2026-01-03T03:04:05Z',
  };
  app.get('/repos/octo/hello', (_req, res) => {
    apiState.repoCalls += 1;
    if (apiState.failRepo) { res.status(500).json({ message: 'boom' }); return; }
    res.json(repoRaw);
  });
  app.get('/repos/octo/hello/languages', (_req, res) => {
    if (apiState.failLanguages) { res.status(500).json({ message: 'boom' }); return; }
    res.json({ TypeScript: 600, Markdown: 200, Python: 200 });
  });
  app.get('/repos/octo/hello/contributors', (_req, res) => {
    res.json([
      { login: 'alice', avatar_url: 'https://avatars.example/alice.png', html_url: 'https://github.com/alice', contributions: 12 },
      { login: 'bob', avatar_url: null, html_url: 'https://github.com/bob', contributions: 4 },
    ]);
  });
  app.get('/repos/octo/hello/stats/commit_activity', (_req, res) => {
    res.json([{ week: weekB, total: 3, days: [0, 0, 0, 0, 0, 0, 0] }, { week: weekA, total: 5, days: [0, 0, 0, 0, 0, 0, 0] }]);
  });
  app.get('/repos/octo/hello/stats/code_frequency', (_req, res) => {
    // 真实 GitHub API 的删除行数为负数
    res.json([[weekB, 10, -2], [weekA, 20, -5]]);
  });
  app.get('/repos/octo/hello/releases', (_req, res) => {
    res.json([
      { tag_name: 'v1.0', name: 'First', published_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/octo/hello/releases/v1.0', prerelease: false, draft: false },
      { tag_name: 'v0.9', name: 'Draft', published_at: null, html_url: null, prerelease: true, draft: true },
    ]);
  });
  app.get('/repos/octo/hello/issues', (req, res) => {
    const state = req.query.state === 'closed' ? 'closed' : 'open';
    if (state === 'open') apiState.openIssuesCalls += 1;
    // 共 10 条：其中 3 条是 PR → 7 个 Issue；open 的 PR 有 2 个。
    const total = state === 'closed' ? 8 : 10;
    res.setHeader('Link', `<https://api.github.com/repos/octo/hello/issues?state=${state}&per_page=1&page=${total}>; rel="last"`);
    res.json([{ id: 1 }]);
  });
  app.get('/repos/octo/hello/pulls', (req, res) => {
    const state = req.query.state === 'closed' ? 'closed' : 'open';
    const total = state === 'open' ? 2 : 3;
    res.setHeader('Link', `<https://api.github.com/repos/octo/hello/pulls?state=${state}&per_page=1&page=${total}>; rel="last"`);
    res.json([{ id: 1 }]);
  });
  app.get('/downloads/range/last-month/:pkg', (req, res) => {
    npmState.calls += 1;
    const pkg = String(req.params.pkg ?? '');
    npmState.lastPackage = pkg;
    if (npmState.fail) { res.status(500).json({ error: 'boom' }); return; }
    if (npmState.missing || npmState.missingNames.has(pkg) || pkg === 'not-published-yet') { res.status(404).json({ error: `package ${pkg} not found` }); return; }
    const end = new Date(Date.UTC(2026, 5, 29));
    const downloads: { day: string; downloads: number }[] = [];
    for (let i = npmState.days - 1; i >= 0; i -= 1) {
      const d = new Date(end.getTime() - i * 86400000);
      downloads.push({ day: d.toISOString().slice(0, 10), downloads: (npmState.days - i) * 10 });
    }
    res.json({ start: downloads[0].day, end: downloads[downloads.length - 1].day, package: pkg, downloads });
  });
  app.get('/registry/:pkg/latest', (req, res) => {
    registryState.calls += 1;
    if (registryState.fail) { res.status(500).json({ error: 'registry down' }); return; }
    const pkg = String(req.params.pkg ?? '').toLowerCase();
    const meta = registryState.packages.get(pkg);
    if (!meta) { res.status(404).json({ error: 'Not found' }); return; }
    res.json({ name: pkg, version: meta.version || '1.0.0', repository: meta.repository });
  });
  await new Promise<void>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve());
    apiServer = s;
  });
  const addr = apiServer.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  process.env.GIT_ATLAS_GITHUB_API = `http://127.0.0.1:${addr.port}`;
  process.env.GIT_ATLAS_NPM_API = `http://127.0.0.1:${addr.port}`;
  process.env.GIT_ATLAS_NPM_REGISTRY = `http://127.0.0.1:${addr.port}/registry`;
}

test('parseGithubRemote 识别常见 GitHub 远端写法', () => {
  for (const url of [
    'https://github.com/octo/hello.git',
    'https://github.com/octo/hello',
    'https://token@github.com/octo/hello.git',
    'git@github.com:octo/hello.git',
    'ssh://git@github.com/octo/hello.git',
  ]) {
    const ref = parseGithubRemote(url);
    assert.deepEqual(ref && { owner: ref.owner, repo: ref.repo, fullName: ref.fullName }, { owner: 'octo', repo: 'hello', fullName: 'octo/hello' }, url);
  }
  assert.equal(parseGithubRemote('https://gitlab.com/octo/hello.git'), null);
  assert.equal(parseGithubRemote('https://github.com/octo'), null);
  assert.equal(parseGithubRemote(''), null);
});

test('parseLocalWeeklyLog 按周累计提交与增删', () => {
  const now = Date.UTC(2026, 5, 10, 12); // 周三
  const ts = Math.floor(Date.UTC(2026, 5, 9, 10) / 1000); // 本周二
  const output = ['\x1e' + ts, '12\t3\tindex.ts', '0\t1\timage.bin', '\x1e' + (ts - 7 * 86400), '4\t0\tnotes.md', '-\t-\timage.bin', ''].join('\n');
  const weeks = parseLocalWeeklyLog(output, now);
  assert.equal(weeks.length, 52);
  const thisWeek = weeks[51];
  assert.equal(thisWeek.commits, 1);
  assert.equal(thisWeek.additions, 12);
  assert.equal(thisWeek.deletions, 4);
  const lastWeek = weeks[50];
  assert.equal(lastWeek.commits, 1);
  assert.equal(lastWeek.additions, 4);
  assert.equal(lastWeek.deletions, 0);
  assert.equal(weeks.reduce((n, w) => n + w.commits, 0), 2);
});

test('getRepoInsights 汇总本地统计与 GitHub API 数据', async () => {
  await startMockApi();
  writeGithubAuth({ token: 'test-token', login: 'octo', name: 'Octo', avatarUrl: null, htmlUrl: null, savedAt: Date.now() });
  clearInsightsCache();
  const repo = makeRepo('https://github.com/octo/hello.git');
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(data.githubFullName, 'octo/hello');
  assert.equal(data.githubError, null);
  assert.deepEqual(data.warnings, []);
  assert.equal(data.local.commits, 2);
  assert.equal(data.local.branches, 2);
  assert.equal(data.local.tags, 1);
  assert.deepEqual(data.local.tagsList, ['v1.0']);
  assert.equal(data.local.files, 3);
  assert.equal(data.local.branchesList.find((b) => b.name === 'main')?.isCurrent, true);
  assert.equal(data.local.recentCommits[0].subject, 'docs: add readme');
  // 扩展名语言统计：.ts → TypeScript, .md → Markdown（feature 分支的 .py 不计入当前分支）
  assert.deepEqual(data.local.languages.map((l) => l.name).sort(), ['Markdown', 'TypeScript']);
  assert.equal(data.local.weeks.reduce((n, w) => n + w.commits, 0), 2);
  assert.ok(data.local.weeks.some((w) => w.additions > 0));
  const gh = data.github!;
  assert.equal(gh.meta.stars, 5);
  assert.equal(gh.meta.forks, 2);
  assert.equal(gh.meta.watchers, 3);
  assert.equal(gh.meta.license, 'MIT');
  assert.equal(gh.meta.description, 'Hello world');
  assert.deepEqual(gh.meta.topics, ['git', 'visualization']);
  assert.deepEqual(gh.languages.map((l) => [l.name, l.percent]), [['TypeScript', 60], ['Markdown', 20], ['Python', 20]]);
  assert.deepEqual(gh.contributors.map((c) => [c.login, c.contributions]), [['alice', 12], ['bob', 4]]);
  // 7 个 issue（10 - 3 个 PR），其中 open PR 2、closed PR 3
  assert.deepEqual(gh.issues, { openIssues: 5, closedIssues: 5, openPrs: 2, closedPrs: 3 });
  assert.equal(gh.releases.length, 1);
  assert.equal(gh.releases[0].tagName, 'v1.0');
  assert.equal(gh.hasCodeFrequency, true);
  assert.equal(gh.weeks.length, 2);
  const sumAdd = gh.weeks.reduce((n, w) => n + w.additions, 0);
  const sumDel = gh.weeks.reduce((n, w) => n + w.deletions, 0);
  assert.equal(sumAdd, 30);
  assert.equal(sumDel, 7);
  // 第二次读取走 60 秒缓存
  const cached = await getRepoInsights(repo);
  assert.equal(cached.cached, true);
  assert.equal(cached.github?.meta.stars, 5);
});

test('getRepoInsights 部分数据源失败时降级并记录 warnings', async () => {
  writeGithubAuth({ token: 'test-token', login: 'octo', name: 'Octo', avatarUrl: null, htmlUrl: null, savedAt: Date.now() });
  clearInsightsCache();
  apiState.failLanguages = true;
  const repo = makeRepo('https://github.com/octo/hello.git');
  const data = await getRepoInsights(repo, { fresh: true });
  apiState.failLanguages = false;
  assert.ok(data.github);
  assert.deepEqual(data.github!.languages, []);
  assert.ok(data.warnings.some((w) => w.includes('语言统计')));
  assert.ok(data.github!.meta.stars === 5);
});

test('getRepoInsights 仓库 API 失败时仍返回本地数据', async () => {
  clearInsightsCache();
  apiState.failRepo = true;
  const repo = makeRepo('https://github.com/octo/hello.git');
  const data = await getRepoInsights(repo, { fresh: true });
  apiState.failRepo = false;
  assert.equal(data.github, null);
  assert.equal(data.githubFullName, 'octo/hello');
  assert.ok(data.githubError && data.githubError.length > 0);
  assert.equal(data.local.commits, 2);
});

test('getRepoInsights 没有 GitHub 远端时只返回本地数据', async () => {
  clearInsightsCache();
  const local = makeRepo('');
  const data = await getRepoInsights(local, { fresh: true });
  assert.equal(data.github, null);
  assert.equal(data.githubFullName, null);
  assert.equal(data.githubError, null);
  assert.equal(data.local.commits, 2);
  clearGithubAuth();
  const data2 = await getRepoInsights(makeRepo('https://github.com/octo/hello.git'), { fresh: true });
  assert.ok(data2.github);
  assert.equal(data2.github!.meta.stars, 5);
  assert.equal(data2.githubError, null);
  assert.equal(data2.local.commits, 2);
});

test('insights 缓存：并发请求单飞、GitHub API 并发受限、有 open_issues_count 时跳过 open issues 请求', async () => {
  writeGithubAuth({ token: 'test-token', login: 'octo', name: 'Octo', avatarUrl: null, htmlUrl: null, savedAt: Date.now() });
  clearInsightsCache();
  const repo = makeRepo('https://github.com/octo/hello.git');
  apiState.repoCalls = 0;
  apiState.openIssuesCalls = 0;
  apiState.activeApi = 0;
  apiState.maxActiveApi = 0;
  apiState.delayMs = 25;
  try {
    const [a, b] = await Promise.all([
      getRepoInsights(repo, { fresh: true }),
      getRepoInsights(repo, { fresh: true }),
    ]);
    assert.equal(a.github?.meta.stars, 5);
    assert.equal(b.github?.meta.stars, 5);
    assert.deepEqual(a.warnings, []);
    assert.equal(apiState.repoCalls, 1, 'concurrent fresh requests should share one build');
    assert.equal(apiState.openIssuesCalls, 0, 'open issues request should be skipped when meta.openIssues exists');
    assert.ok(apiState.maxActiveApi <= 4, `GitHub API concurrency exceeded: ${apiState.maxActiveApi}`);
    const cached = await getRepoInsights(repo);
    assert.equal(cached.cached, true);
    assert.equal(cached.stale, undefined);
  } finally {
    apiState.delayMs = 0;
  }
});

test('GET /api/github/insights 支持 ETag 与 If-None-Match 304', async () => {
  clearInsightsCache();
  const repo = makeRepo('https://github.com/octo/hello.git');
  rememberRepo(repo);
  const app = express();
  registerGithubRoutes(app);
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const url = `http://127.0.0.1:${addr.port}/api/github/insights?repo=${encodeURIComponent(repo)}`;
    const r1 = await fetch(url);
    assert.equal(r1.status, 200);
    const etag = r1.headers.get('etag');
    assert.ok(etag && etag.startsWith('"'));
    assert.equal(r1.headers.get('cache-control'), 'private, no-cache');
    const body1 = await r1.json() as { cached: boolean; github: { meta: { stars: number } } };
    assert.equal(body1.cached, false);
    assert.equal(body1.github.meta.stars, 5);
    const r2 = await fetch(url, { headers: { 'if-none-match': etag! } });
    assert.equal(r2.status, 304);
    assert.equal(await r2.text(), '');
    const r3 = await fetch(url, { headers: { 'if-none-match': `W/${etag}` } });
    assert.equal(r3.status, 304);
    const r4 = await fetch(`${url}&fresh=1`, { headers: { 'if-none-match': etag! } });
    assert.equal(r4.status, 304);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('getRepoInsights：GitHub 刷新失败或仓库失效时回退 stale 缓存', async () => {
  clearInsightsCache();
  const repo = makeRepo('https://github.com/octo/hello.git');
  const first = await getRepoInsights(repo, { fresh: true });
  assert.ok(first.github);
  assert.equal(first.stale, undefined);
  apiState.failRepo = true;
  try {
    const stale = await getRepoInsights(repo, { fresh: true });
    assert.equal(stale.cached, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.github?.meta.stars, 5);
    assert.ok(stale.warnings.some((w) => w.includes('刷新失败')));
  } finally {
    apiState.failRepo = false;
  }
  fs.rmSync(repo, { recursive: true, force: true });
  const stale2 = await getRepoInsights(repo, { fresh: true });
  assert.equal(stale2.cached, true);
  assert.equal(stale2.stale, true);
  assert.equal(stale2.github?.meta.stars, 5);
});

test('parseNpmManifest 只接受公开且合法的包名', () => {
  assert.deepEqual(parseNpmManifest('{"name":"hello-pkg","version":"1.0.0"}'), { name: 'hello-pkg', version: '1.0.0' });
  assert.deepEqual(parseNpmManifest('{"name":"@scope/hello-pkg","version":"2.0.0"}'), { name: '@scope/hello-pkg', version: '2.0.0' });
  assert.deepEqual(parseNpmManifest('{"name":"hello-pkg"}'), { name: 'hello-pkg', version: null });
  assert.equal(parseNpmManifest('{"name":"x","version":"1.0.0","private":true}'), null);
  assert.equal(parseNpmManifest('{"version":"1.0.0"}'), null);
  assert.equal(parseNpmManifest('{"name":"Bad Name"}'), null);
  assert.equal(parseNpmManifest('{"name":"@scope/"}'), null);
  assert.equal(parseNpmManifest('{"name":".hidden"}'), null);
  assert.equal(parseNpmManifest('not json'), null);
  assert.equal(parseNpmManifest(''), null);
  assert.equal(parseNpmManifest(undefined), null);
});

test('getRepoInsights 读取 package.json 对应 npm 包的下载量（含 scoped 包）', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.days = 30;
  const repo = makeRepo('');
  addPackageJson(repo, { name: 'hello-pkg', version: '1.2.3' });
  npmState.calls = 0;
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.equal(npmState.lastPackage, 'hello-pkg');
  assert.equal(data.npmError, null);
  const npm = data.npm!;
  assert.equal(npm.packageName, 'hello-pkg');
  assert.equal(npm.version, '1.2.3');
  assert.equal(npm.url, 'https://www.npmjs.com/package/hello-pkg');
  assert.equal(npm.daily.length, 30);
  assert.equal(npm.rangeStart, '2026-05-31');
  assert.equal(npm.rangeEnd, '2026-06-29');
  assert.equal(npm.daily[0].downloads, 10);
  assert.equal(npm.daily[29].downloads, 300);
  assert.equal(npm.lastDay, 300);
  assert.equal(npm.lastWeek, 1890);
  assert.equal(npm.lastMonth, 4650);
  assert.deepEqual(data.warnings, []);
  // scoped 包名要整体 URL 编码后请求
  const scopedRepo = makeRepo('');
  addPackageJson(scopedRepo, { name: '@scope/hello-pkg', version: '2.0.0' });
  npmState.calls = 0;
  const scoped = await getRepoInsights(scopedRepo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.equal(npmState.lastPackage, '@scope/hello-pkg');
  assert.equal(scoped.npm?.packageName, '@scope/hello-pkg');
  assert.equal(scoped.npm?.url, 'https://www.npmjs.com/package/@scope/hello-pkg');
  assert.equal(scoped.npm?.lastWeek, 1890);
  assert.equal(scoped.npmError, null);
});

test('getRepoInsights：private 包、非包项目、坏 package.json 都不请求 npm', async () => {
  clearInsightsCache();
  npmState.calls = 0;
  const priv = makeRepo('');
  addPackageJson(priv, { name: 'private-tool', version: '1.0.0', private: true });
  const a = await getRepoInsights(priv, { fresh: true });
  assert.equal(a.npm, null);
  assert.equal(a.npmError, null);
  assert.equal(npmState.calls, 0);
  const plain = makeRepo('');
  const b = await getRepoInsights(plain, { fresh: true });
  assert.equal(b.npm, null);
  assert.equal(b.npmError, null);
  assert.equal(npmState.calls, 0);
  const bad = makeRepo('');
  fs.writeFileSync(path.join(bad, 'package.json'), '{oops', 'utf8');
  gitSync(bad, ['add', '-A']);
  gitSync(bad, ['commit', '-m', 'chore: bad package.json']);
  const c = await getRepoInsights(bad, { fresh: true });
  assert.equal(c.npm, null);
  assert.equal(c.npmError, null);
  assert.equal(npmState.calls, 0);
});

test('getRepoInsights：npm 上还没有这个包时 npm 为 null 且不报错', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  const repo = makeRepo('');
  addPackageJson(repo, { name: 'not-published-yet', version: '0.0.1' });
  npmState.calls = 0;
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.equal(data.npm, null);
  assert.equal(data.npmError, null);
  assert.equal(data.warnings.length, 0);
});

test('getRepoInsights：npm 接口失败时保留包信息并记录 npmError 与 warning', async () => {
  clearInsightsCache();
  npmState.days = 30;
  npmState.missing = false;
  const repo = makeRepo('');
  addPackageJson(repo, { name: 'hello-pkg', version: '1.2.3' });
  npmState.calls = 0;
  npmState.fail = true;
  try {
    const data = await getRepoInsights(repo, { fresh: true });
    assert.equal(npmState.calls, 1);
    assert.ok(data.npm);
    assert.equal(data.npm!.packageName, 'hello-pkg');
    assert.equal(data.npm!.version, '1.2.3');
    assert.equal(data.npm!.lastDay, null);
    assert.equal(data.npm!.lastWeek, null);
    assert.equal(data.npm!.lastMonth, null);
    assert.deepEqual(data.npm!.daily, []);
    assert.equal(data.npmError, 'npm 下载量暂时取不到。');
    assert.ok(data.warnings.includes('npm 下载量暂时取不到。'));
    assert.equal(data.local.commits, 3);
  } finally {
    npmState.fail = false;
  }
});

test('getRepoInsights：包未发布且 registry 也失败时不展示 npm 卡片和报错', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  registryState.fail = true;
  try {
    const repo = makeRepo('');
    addPackageJson(repo, { name: 'not-published-yet', version: '0.0.1' });
    const data = await getRepoInsights(repo, { fresh: true });
    assert.equal(data.npm, null);
    assert.equal(data.npmError, null);
    assert.equal(data.warnings.length, 0);
  } finally {
    registryState.fail = false;
  }
});

test('parseNpmRegistryLatest 与 npmRepoIdentity 识别 registry 元数据和仓库归属', () => {
  const info = parseNpmRegistryLatest({ name: 'kb-workbench', version: '1.0.35', repository: { url: 'git+https://github.com/xinghe-1018/kb-workbench.git' } });
  assert.equal(info?.name, 'kb-workbench');
  assert.equal(info?.version, '1.0.35');
  assert.equal(info?.repositoryUrl, 'git+https://github.com/xinghe-1018/kb-workbench.git');
  assert.equal(parseNpmRegistryLatest({ name: '@scope/pkg', version: '2.0.0', repository: 'https://github.com/a/b' })?.repositoryUrl, 'https://github.com/a/b');
  assert.equal(parseNpmRegistryLatest({ name: '.hidden' }), null);
  assert.equal(parseNpmRegistryLatest(null), null);
  assert.equal(npmRepoIdentity('git+https://github.com/xinghe-1018/kb-workbench.git'), 'github.com/xinghe-1018/kb-workbench');
  assert.equal(npmRepoIdentity('git@github.com:Octo/Hello.git'), 'github.com/octo/hello');
  assert.equal(npmRepoIdentity('git@github.com-new:Octo/Hello.git'), 'github.com/octo/hello');
  assert.equal(npmRepoIdentity('git+ssh://git@github.com/octo/hello.git'), 'github.com/octo/hello');
  assert.equal(npmRepoIdentity('github:octo/hello'), 'github.com/octo/hello');
  assert.equal(npmRepoIdentity('https://gitlab.com/group/sub/proj.git'), 'gitlab.com/group/sub/proj');
  // GitLab 多级子组保留完整路径，不同顶层分组下的同名仓库不能碰撞。
  assert.notEqual(npmRepoIdentity('https://gitlab.com/group-a/sub/proj.git'), npmRepoIdentity('https://gitlab.com/group-b/sub/proj.git'));
  assert.equal(npmRepoIdentity('git@github.com.work:Octo/Hello.git'), 'github.com/octo/hello');
  // 带点的伪域名不能借前缀匹配伪装成 github.com。
  assert.equal(npmRepoIdentity('git@github.com.evil.com:Octo/Hello.git'), 'github.com.evil.com/octo/hello');
  assert.equal(npmRepoIdentity(''), null);
  assert.equal(npmRepoIdentity('not a url'), null);
});

test('getRepoInsights：没有 package.json 时按 manifest.json 的 id 关联 npm 包', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.missingNames.clear();
  registryState.packages.clear();
  npmState.calls = 0;
  registryState.calls = 0;
  registryState.packages.set('kb-workbench', { version: '1.0.35', repository: { url: 'git+https://github.com/xinghe-1018/kb-workbench.git' } });
  const repo = makeRepo('https://github.com/xinghe-1018/kb-workbench.git');
  addManifestJson(repo, { id: 'kb-workbench', version: '1.0.35', minAppVersion: '1.0.0' });
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(registryState.calls, 1);
  assert.equal(npmState.calls, 1);
  assert.equal(data.npm?.packageName, 'kb-workbench');
  assert.equal(data.npm?.version, '1.0.35');
  assert.equal(data.npm?.lastWeek, 1890);
  assert.equal(data.npmError, null);
});

test('getRepoInsights：同名 npm 包的 repository 不属于本仓库时不展示，也不请求下载量', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.missingNames.clear();
  registryState.packages.clear();
  registryState.packages.set('wmd', { version: '0.2.11' });
  const repo = makeRepo('https://github.com/octo/hello.git');
  addManifestJson(repo, { id: 'wmd', version: '0.2.11' });
  npmState.calls = 0;
  const noRepoField = await getRepoInsights(repo, { fresh: true });
  assert.equal(noRepoField.npm, null);
  assert.equal(noRepoField.npmError, null);
  assert.equal(npmState.calls, 0);
  const otherRepo = makeRepo('https://github.com/octo/hello.git');
  const dirName = path.basename(otherRepo);
  registryState.packages.set(dirName, { version: '1.0.0', repository: { url: 'https://github.com/someone/else.git' } });
  npmState.calls = 0;
  const mismatch = await getRepoInsights(otherRepo, { fresh: true });
  assert.equal(mismatch.npm, null);
  assert.equal(mismatch.npmError, null);
  assert.equal(npmState.calls, 0);
});

test('getRepoInsights：没有 package.json 时按仓库名并在 repository 匹配后读取下载量', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.missingNames.clear();
  registryState.packages.clear();
  const repo = makeRepo('https://github.com/octo/hello.git');
  const dirName = path.basename(repo).toLowerCase();
  registryState.packages.set(dirName, { version: '1.4.0', repository: { url: 'git+https://github.com/octo/hello.git' } });
  npmState.calls = 0;
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.equal(data.npm?.packageName, dirName);
  assert.equal(data.npm?.version, '1.4.0');
  assert.equal(data.npm?.lastWeek, 1890);
  assert.equal(data.npmError, null);
});

test('getRepoInsights：package.json 的包已发布但下载统计还没生成时保留卡片', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.missingNames.clear();
  npmState.missingNames.add('fresh-pkg');
  registryState.packages.clear();
  registryState.packages.set('fresh-pkg', { version: '1.0.0', repository: { url: 'https://github.com/octo/hello.git' } });
  const repo = makeRepo('');
  addPackageJson(repo, { name: 'fresh-pkg', version: '1.0.0' });
  npmState.calls = 0;
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.ok(data.npm);
  assert.equal(data.npm?.packageName, 'fresh-pkg');
  assert.equal(data.npm?.version, '1.0.0');
  assert.deepEqual(data.npm?.daily, []);
  assert.equal(data.npm?.lastWeek, null);
  assert.equal(data.npmError, null);
  assert.equal(data.warnings.length, 0);
});

test('getRepoInsights：回退识别到的 npm 包没有下载统计时仍展示包名', async () => {
  clearInsightsCache();
  npmState.fail = false;
  npmState.missing = false;
  npmState.missingNames.clear();
  npmState.missingNames.add('kb-workbench');
  registryState.packages.clear();
  registryState.packages.set('kb-workbench', { version: '1.0.35', repository: { url: 'git+https://github.com/xinghe-1018/kb-workbench.git' } });
  const repo = makeRepo('https://github.com/xinghe-1018/kb-workbench.git');
  addManifestJson(repo, { id: 'kb-workbench', version: '1.0.35' });
  npmState.calls = 0;
  const data = await getRepoInsights(repo, { fresh: true });
  assert.equal(npmState.calls, 1);
  assert.ok(data.npm);
  assert.equal(data.npm?.packageName, 'kb-workbench');
  assert.equal(data.npm?.version, '1.0.35');
  assert.deepEqual(data.npm?.daily, []);
  assert.equal(data.npmError, null);
});
