import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import express from 'express';

const TMP_BASE = process.env.GIT_ATLAS_TEST_TMP || (fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : os.tmpdir());
fs.mkdirSync(TMP_BASE, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-workspace-tools-'));
const REAL_GLOBAL = path.join(os.homedir(), '.gitconfig');
const realGlobalBefore = fs.existsSync(REAL_GLOBAL) ? fs.readFileSync(REAL_GLOBAL) : null;
const GLOBAL_CFG = path.join(TMP, 'global.gitconfig');

process.env.GIT_ATLAS_HOME = path.join(TMP, 'state');
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CFG;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
process.env.GIT_AUTHOR_NAME = 'Atlas Test';
process.env.GIT_AUTHOR_EMAIL = 'atlas@example.com';
process.env.GIT_COMMITTER_NAME = 'Atlas Test';
process.env.GIT_COMMITTER_EMAIL = 'atlas@example.com';
process.env.GIT_ATLAS_EXTERNAL_DRY_RUN = '1';
fs.mkdirSync(process.env.GIT_ATLAS_HOME, { recursive: true });

const { registerCoreRoutes } = await import('../server/routes/core.ts');
const { registerRepoRoutes } = await import('../server/routes/repos.ts');

let seq = 0;
const servers: { close: (cb?: () => void) => void }[] = [];

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function gitRun(cwd: string, args: string[]) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
    windowsHide: true,
  });
}

function gitSync(cwd: string, args: string[]): string {
  const r = gitRun(cwd, args);
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout;
}

function newRepo(name: string, identity = true): string {
  const dir = path.join(TMP, name + '-' + (++seq));
  fs.mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  if (identity) {
    gitSync(dir, ['config', 'user.name', 'Atlas Test']);
    gitSync(dir, ['config', 'user.email', 'atlas@example.com']);
  }
  return dir;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  registerCoreRoutes(app);
  registerRepoRoutes(app);
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err && typeof err === 'object' && typeof err.status === 'number') {
      const { name: _n, message, stack: _s, status, ...extra } = err;
      res.status(status).json({ ...extra, error: message });
    } else {
      res.status(500).json({ error: 'INTERNAL' });
    }
  });
  const server = app.listen(0, '127.0.0.1');
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { base: 'http://127.0.0.1:' + port };
}

const { base } = await startServer();

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json();
  return { status: res.status, data };
}

function fsRead(repo: string, p: string) {
  return call('GET', '/api/fs/read?' + new URLSearchParams({ repo, path: p }).toString());
}

function makeGitWithoutLfs(): { path: string } | null {
  const dir = path.join(TMP, 'no-lfs-git-' + (++seq));
  try {
    if (process.platform === 'win32') {
      const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
      const realBin = path.resolve(execPath, '..', '..', 'bin');
      const realGit = path.join(realBin, 'git.exe');
      const falseExe = path.resolve(execPath, '..', '..', '..', 'usr', 'bin', 'false.exe');
      if (!fs.existsSync(realGit) || !fs.existsSync(falseExe)) return null;
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(realGit, path.join(dir, 'git.exe'));
      fs.copyFileSync(falseExe, path.join(dir, 'git-lfs.exe'));
      const origPath = process.env.PATH || '';
      return { path: dir + path.delimiter + realBin + path.delimiter + origPath };
    }
    fs.mkdirSync(dir, { recursive: true });
    const shim = path.join(dir, 'git-lfs');
    fs.writeFileSync(shim, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(shim, 0o755);
    return { path: dir + path.delimiter + (process.env.PATH || '') };
  } catch {
    return null;
  }
}

// ============ identity ============

test('identity: repo/global scopes, effective fallback, complete, immediate repoInfo refresh, no real global pollution', async () => {
  const repo1 = newRepo('id-repo1', false);
  let r = await call('POST', '/api/repos/open', { path: repo1 });
  assert.equal(r.status, 200);

  r = await call('GET', '/api/settings/identity?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    repo: { name: '', email: '' },
    global: { name: '', email: '' },
    effective: { name: '', email: '' },
    complete: false,
  });

  // 预热 repoInfo 缓存（meta TTL 3s），写入身份后必须立刻刷新
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.status, 200);
  assert.equal(r.data.user.name, '');
  assert.equal(r.data.user.email, '');

  r = await call('POST', '/api/settings/identity', { repo: repo1, name: '  Local User  ', email: ' local@example.com ' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    repo: { name: 'Local User', email: 'local@example.com' },
    global: { name: '', email: '' },
    effective: { name: 'Local User', email: 'local@example.com' },
    complete: true,
  });
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.status, 200);
  assert.equal(r.data.user.name, 'Local User');
  assert.equal(r.data.user.email, 'local@example.com');
  assert.equal(gitSync(repo1, ['config', '--local', '--get', 'user.name']).trim(), 'Local User');
  assert.equal(gitSync(repo1, ['config', '--local', '--get', 'user.email']).trim(), 'local@example.com');

  // 再次更新仍立即生效
  r = await call('POST', '/api/settings/identity', { repo: repo1, name: 'Local Two', email: 'two@example.com' });
  assert.equal(r.status, 200);
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.data.user.name, 'Local Two');
  assert.equal(r.data.user.email, 'two@example.com');

  // 校验：非法输入 400，不落盘
  const bad = [
    { repo: repo1, name: '', email: 'a@b.com' },
    { repo: repo1, name: '   ', email: 'a@b.com' },
    { repo: repo1, name: 'Ok', email: 'not-an-email' },
    { repo: repo1, name: 'Ok', email: 'a@b.com\ninjected' },
    { repo: repo1, name: 'Bad\nName', email: 'a@b.com' },
    { repo: repo1, name: 'x'.repeat(101), email: 'a@b.com' },
    { repo: repo1, name: 'Ok', email: 'a@b.com', global: 'yes' },
    { repo: repo1, name: 'Ok' },
  ];
  for (const b of bad) {
    r = await call('POST', '/api/settings/identity', b);
    assert.equal(r.status, 400, 'expected 400 for ' + JSON.stringify(b));
  }
  assert.equal(gitSync(repo1, ['config', '--local', '--get', 'user.name']).trim(), 'Local Two');
  assert.equal(gitSync(repo1, ['config', '--local', '--get', 'user.email']).trim(), 'two@example.com');

  // 无本地身份仓库 + global 作用域
  const repo2 = newRepo('id-repo2', false);
  await call('POST', '/api/repos/open', { path: repo2 });
  r = await call('GET', '/api/settings/identity?' + new URLSearchParams({ repo: repo2 }).toString());
  assert.equal(r.data.complete, false);
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo2 }).toString());
  assert.equal(r.data.user.name, '');

  r = await call('POST', '/api/settings/identity', { repo: repo2, name: 'Global User', email: 'global@example.com', global: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    repo: { name: '', email: '' },
    global: { name: 'Global User', email: 'global@example.com' },
    effective: { name: 'Global User', email: 'global@example.com' },
    complete: true,
  });
  // 全局写入后 repo2 的缓存必须立即失效
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo2 }).toString());
  assert.equal(r.data.user.name, 'Global User');
  assert.equal(r.data.user.email, 'global@example.com');

  // repo1 本地身份优先于全局
  r = await call('GET', '/api/settings/identity?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.data.repo.name, 'Local Two');
  assert.equal(r.data.global.name, 'Global User');
  assert.equal(r.data.effective.name, 'Local Two');
  assert.equal(r.data.effective.email, 'two@example.com');
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo1 }).toString());
  assert.equal(r.data.user.name, 'Local Two');
  assert.equal(r.data.user.email, 'two@example.com');

  // 新的无本地身份仓库继承全局
  const repo3 = newRepo('id-repo3', false);
  await call('POST', '/api/repos/open', { path: repo3 });
  r = await call('GET', '/api/settings/identity?' + new URLSearchParams({ repo: repo3 }).toString());
  assert.deepEqual(r.data, {
    repo: { name: '', email: '' },
    global: { name: 'Global User', email: 'global@example.com' },
    effective: { name: 'Global User', email: 'global@example.com' },
    complete: true,
  });
  r = await call('GET', '/api/repo/info?' + new URLSearchParams({ repo: repo3 }).toString());
  assert.equal(r.data.user.name, 'Global User');
  assert.equal(r.data.user.email, 'global@example.com');

  // 全局配置只写入临时 GIT_CONFIG_GLOBAL 文件
  assert.equal(gitSync(TMP, ['config', '--global', '--get', 'user.name']).trim(), 'Global User');
  assert.equal(gitSync(TMP, ['config', '--global', '--get', 'user.email']).trim(), 'global@example.com');
  assert.ok(fs.existsSync(GLOBAL_CFG));
  assert.ok(GLOBAL_CFG.startsWith(TMP));
  const realAfter = fs.existsSync(REAL_GLOBAL) ? fs.readFileSync(REAL_GLOBAL) : null;
  assert.equal(
    realAfter === null ? null : realAfter.toString('utf8'),
    realGlobalBefore === null ? null : realGlobalBefore.toString('utf8'),
    '测试不得修改真实 ~/.gitconfig',
  );
});

// ============ workspace files ============

test('fs: read/write/list safety, limits, binary, truncate, FILE_EXISTS, files endpoint', async () => {
  const repo = newRepo('fs-repo');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\nworld\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'nested content\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\nignored/\n');
  fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0x00, 0x41, 0x42, 0x00, 0x43]));
  fs.writeFileSync(path.join(repo, 'big.txt'), 'A'.repeat(512 * 1024 + 100));
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-qm', 'init']);
  await call('POST', '/api/repos/open', { path: repo });

  let r = await fsRead(repo, 'README.md');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: 'README.md', content: 'hello\nworld\n', size: 12, binary: false, truncated: false });

  r = await fsRead(repo, 'src/app.txt');
  assert.equal(r.status, 200);
  assert.equal(r.data.content, 'nested content\n');
  assert.equal(r.data.path, 'src/app.txt');

  r = await fsRead(repo, 'bin.dat');
  assert.equal(r.status, 200);
  assert.equal(r.data.binary, true);
  assert.equal(r.data.content, '');
  assert.equal(r.data.size, 5);
  assert.equal(r.data.truncated, false);

  r = await fsRead(repo, 'big.txt');
  assert.equal(r.status, 200);
  assert.equal(r.data.truncated, true);
  assert.equal(r.data.binary, false);
  assert.equal(r.data.size, 512 * 1024 + 100);
  assert.equal(Buffer.byteLength(r.data.content, 'utf8'), 512 * 1024);

  // 新建嵌套文件 + 自动建父目录
  const createdBody = '新内容\n';
  r = await call('POST', '/api/fs/write', { repo, path: 'nested/deep/new.txt', content: createdBody, create: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: 'nested/deep/new.txt', size: Buffer.byteLength(createdBody), created: true });
  assert.equal(fs.readFileSync(path.join(repo, 'nested', 'deep', 'new.txt'), 'utf8'), createdBody);

  // create=true 已存在 -> 400 FILE_EXISTS，内容不变
  r = await call('POST', '/api/fs/write', { repo, path: 'nested/deep/new.txt', content: 'overwrite', create: true });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'FILE_EXISTS');
  assert.equal(fs.readFileSync(path.join(repo, 'nested', 'deep', 'new.txt'), 'utf8'), createdBody);

  // 更新已有文件
  r = await call('POST', '/api/fs/write', { repo, path: 'README.md', content: 'updated' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: 'README.md', size: 7, created: false });
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'updated');

  // 新建普通写入（create 省略）
  r = await call('POST', '/api/fs/write', { repo, path: 'auto/created.txt', content: 'one' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: 'auto/created.txt', size: 3, created: true });
  r = await call('POST', '/api/fs/write', { repo, path: 'auto/created.txt', content: 'two' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { path: 'auto/created.txt', size: 3, created: false });

  // 写上限 1MB
  r = await call('POST', '/api/fs/write', { repo, path: 'too-big.txt', content: 'x'.repeat(1024 * 1024 + 1) });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'FILE_TOO_LARGE');
  assert.equal(fs.existsSync(path.join(repo, 'too-big.txt')), false);

  // 路径安全：读、写都拒绝
  const badReadPaths = [
    '../outside-workspace.txt', '..\\outside-workspace.txt', 'nested/../../outside-workspace.txt',
    path.join(TMP, 'outside-workspace.txt'), 'C:\\Windows\\win.ini', '/etc/passwd',
    'README.md\0x', '.git/config', '.GIT/config', '.git\\config', 'src/../.git/HEAD',
    ...(process.platform === 'win32' ? ['.Git./config'] : []),
  ];
  for (const p of badReadPaths) {
    r = await fsRead(repo, p);
    assert.equal(r.status, 400, 'read should reject ' + JSON.stringify(p));
  }
  const badWritePaths = [
    '../outside-write.txt', '..\\outside-write.txt', path.join(TMP, 'outside-write.txt'),
    'C:\\Windows\\evil.txt', '/tmp/evil.txt', 'x\0y.txt', '.git/config', '.GIT/hooks/pre-commit',
  ];
  for (const p of badWritePaths) {
    r = await call('POST', '/api/fs/write', { repo, path: p, content: 'evil', create: true });
    assert.equal(r.status, 400, 'write should reject ' + JSON.stringify(p));
  }
  assert.equal(fs.existsSync(path.join(TMP, 'outside-write.txt')), false);
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8').includes('evil'), false);

  // 读目录 / 读缺失 / 写目录
  r = await fsRead(repo, 'src');
  assert.equal(r.status, 400);
  r = await fsRead(repo, 'missing.txt');
  assert.equal(r.status, 404);
  r = await call('POST', '/api/fs/write', { repo, path: 'src', content: 'x' });
  assert.equal(r.status, 400);
  r = await call('POST', '/api/fs/write', { repo, path: 'top.txt', content: 123 });
  assert.equal(r.status, 400);

  // 文件列表：已跟踪 + 未跟踪未被忽略，去重、正斜杠、不含 .git
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'u');
  fs.writeFileSync(path.join(repo, 'debug.log'), 'ignored log');
  fs.mkdirSync(path.join(repo, 'ignored'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'ignored', 'secret.txt'), 'ignored dir');
  r = await call('GET', '/api/fs/files?' + new URLSearchParams({ repo }).toString());
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.files));
  const files: string[] = r.data.files;
  for (const want of ['README.md', 'src/app.txt', '.gitignore', 'bin.dat', 'big.txt', 'untracked.txt', 'nested/deep/new.txt', 'auto/created.txt']) {
    assert.ok(files.includes(want), 'files should include ' + want + ', got ' + JSON.stringify(files));
  }
  assert.equal(files.includes('debug.log'), false);
  assert.equal(files.some((f) => f.includes('ignored/')), false);
  assert.equal(files.some((f) => f.includes('\\')), false);
  assert.equal(files.some((f) => f.startsWith('./') || f.startsWith('/')), false);
  assert.equal(files.some((f) => f.toLowerCase().split('/').includes('.git')), false);
  assert.equal(new Set(files).size, files.length, 'files deduped');
});

test('fs: symlink/junction escape rejected for read and write', async (t) => {
  const repo = newRepo('fs-link');
  fs.writeFileSync(path.join(repo, 'inside.txt'), 'ok');
  const outside = path.join(TMP, 'outside-link-' + (++seq));
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const link = path.join(repo, 'link-out');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    t.skip('无法创建符号链接: ' + (err instanceof Error ? err.message : String(err)));
    return;
  }
  await call('POST', '/api/repos/open', { path: repo });
  let r = await fsRead(repo, 'link-out/secret.txt');
  assert.equal(r.status, 400, 'symlink dir escape read');
  r = await fsRead(repo, 'link-out');
  assert.equal(r.status, 400, 'symlink itself read');
  r = await call('POST', '/api/fs/write', { repo, path: 'link-out/evil.txt', content: 'evil', create: true });
  assert.equal(r.status, 400, 'symlink dir escape write new');
  assert.equal(fs.existsSync(path.join(outside, 'evil.txt')), false);
  r = await call('POST', '/api/fs/write', { repo, path: 'link-out/secret.txt', content: 'hacked' });
  assert.equal(r.status, 400, 'symlink dir escape write existing');
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
  // 仓库内普通文件仍可读写
  r = await fsRead(repo, 'inside.txt');
  assert.equal(r.status, 200);
  assert.equal(r.data.content, 'ok');
});

// ============ external open (dry-run only) ============

test('open-external: dry-run both targets, target whitelist, path containment, no spawn', async () => {
  assert.equal(process.env.GIT_ATLAS_EXTERNAL_DRY_RUN, '1');
  const repo = newRepo('open-repo');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  await call('POST', '/api/repos/open', { path: repo });

  let r = await call('POST', '/api/repo/open-external', { repo, target: 'explorer' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, opened: 'dry-run:explorer' });

  r = await call('POST', '/api/repo/open-external', { repo, target: 'editor' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, opened: 'dry-run:editor' });

  r = await call('POST', '/api/repo/open-external', { repo, target: 'explorer', path: 'a.txt' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, opened: 'dry-run:explorer' });

  r = await call('POST', '/api/repo/open-external', { repo, target: 'editor', path: 'a.txt' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, opened: 'dry-run:editor' });

  r = await call('POST', '/api/repo/open-external', { repo, target: 'editor', path: 'sub' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, opened: 'dry-run:editor' });

  for (const target of ['terminal', 'Explorer', 'code', '', undefined, null, 1]) {
    r = await call('POST', '/api/repo/open-external', { repo, target });
    assert.equal(r.status, 400, 'bad target ' + JSON.stringify(target));
  }
  for (const p of ['../outside.txt', '..\\outside.txt', '.git/config', 'C:\\Windows\\win.ini', '/etc/passwd', 'missing.txt', 'a.txt/child']) {
    r = await call('POST', '/api/repo/open-external', { repo, target: 'editor', path: p });
    assert.equal(r.status, 400, 'bad path ' + JSON.stringify(p));
    r = await call('POST', '/api/repo/open-external', { repo, target: 'explorer', path: p });
    assert.equal(r.status, 400, 'bad path explorer ' + JSON.stringify(p));
  }
});

// ============ Git LFS ============

test('lfs: attributes/pointers, pull skipped and tracked, uninstalled 400 LFS_NOT_INSTALLED, grep fallback', async (t) => {
  const repoA = newRepo('lfs-none');
  fs.writeFileSync(path.join(repoA, 'readme.txt'), 'plain');
  gitSync(repoA, ['add', '-A']);
  gitSync(repoA, ['commit', '-qm', 'init']);
  await call('POST', '/api/repos/open', { path: repoA });

  let r = await call('GET', '/api/lfs?' + new URLSearchParams({ repo: repoA }).toString());
  assert.equal(r.status, 200);
  assert.equal(r.data.tracked, false);
  assert.deepEqual(r.data.attributes, []);
  assert.deepEqual(r.data.pointers, []);
  const installedNow: boolean = r.data.installed;
  if (installedNow) {
    r = await call('POST', '/api/lfs/pull', { repo: repoA });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true, output: '', skipped: true });
  }

  const repoB = newRepo('lfs-tracked');
  fs.writeFileSync(path.join(repoB, '.gitattributes'), [
    '# git lfs',
    '*.bin filter=lfs diff=lfs merge=lfs -text',
    '*.png filter=lfs',
    '# *.bak filter=lfs',
    '*.txt text eol=lf',
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(repoB, 'assets'), { recursive: true });
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 5\n';
  fs.writeFileSync(path.join(repoB, 'assets', 'big.bin'), pointer);
  gitSync(repoB, ['add', '-A']);
  gitSync(repoB, ['commit', '-qm', 'lfs']);
  await call('POST', '/api/repos/open', { path: repoB });

  r = await call('GET', '/api/lfs?' + new URLSearchParams({ repo: repoB }).toString());
  assert.equal(r.status, 200);
  assert.equal(r.data.tracked, true);
  assert.deepEqual(r.data.attributes, ['*.bin filter=lfs diff=lfs merge=lfs -text', '*.png filter=lfs']);
  assert.ok(r.data.pointers.includes('assets/big.bin'), 'pointers=' + JSON.stringify(r.data.pointers));
  if (installedNow) {
    // 有 LFS 指针但没有远端：git lfs pull 失败 -> 422 + detail/command
    r = await call('POST', '/api/lfs/pull', { repo: repoB });
    assert.equal(r.status, 422, JSON.stringify(r.data));
    assert.equal(r.data.code, 'LFS_PULL_FAILED');
    assert.equal(r.data.command, 'git lfs pull');
    assert.equal(typeof r.data.detail, 'string');
    assert.ok(r.data.detail.length > 0);
  }

  // 有 filter=lfs 属性但没有指针对象：pull 真正执行且成功（skipped:false）
  const repoC = newRepo('lfs-attr-only');
  fs.writeFileSync(path.join(repoC, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(repoC, 'notes.txt'), 'plain\n');
  gitSync(repoC, ['add', '-A']);
  gitSync(repoC, ['commit', '-qm', 'lfs attrs']);
  await call('POST', '/api/repos/open', { path: repoC });
  r = await call('GET', '/api/lfs?' + new URLSearchParams({ repo: repoC }).toString());
  assert.equal(r.status, 200);
  assert.equal(r.data.tracked, true);
  assert.deepEqual(r.data.attributes, ['*.bin filter=lfs diff=lfs merge=lfs -text']);
  assert.deepEqual(r.data.pointers, []);
  if (installedNow) {
    r = await call('POST', '/api/lfs/pull', { repo: repoC });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.ok, true);
    assert.equal(r.data.skipped, false);
    assert.equal(typeof r.data.output, 'string');
  }

  // 未安装场景：PATH 隔离（临时 git.exe + 假 git-lfs.exe，绝不改真实安装）
  const fake = makeGitWithoutLfs();
  if (!fake) {
    t.skip('无法构造不含 git-lfs 的 PATH');
    return;
  }
  const savedPath = process.env.PATH;
  process.env.PATH = fake.path;
  try {
    r = await call('GET', '/api/lfs?' + new URLSearchParams({ repo: repoB }).toString());
    assert.equal(r.status, 200);
    assert.equal(r.data.installed, false);
    assert.equal(r.data.tracked, true);
    assert.deepEqual(r.data.attributes, ['*.bin filter=lfs diff=lfs merge=lfs -text', '*.png filter=lfs']);
    assert.ok(r.data.pointers.includes('assets/big.bin'), 'grep fallback pointers=' + JSON.stringify(r.data.pointers));

    r = await call('POST', '/api/lfs/pull', { repo: repoB });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'LFS_NOT_INSTALLED');
    assert.equal(r.data.error, '本机还没有安装 Git LFS');
  } finally {
    process.env.PATH = savedPath;
  }
});
