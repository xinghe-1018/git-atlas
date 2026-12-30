#!/usr/bin/env node
// GitAtlas backend acceptance suite (canonical contract: docs/research/05-server-design.md section 6).
// Independent, zero-dependency (Node >= 20, git CLI). Uses a temp GIT_ATLAS_HOME + isolated HOME/git config,
// spawns a real server on a free port with PORT + GIT_ATLAS_HOME, never touches port 3210 or ~/.git-atlas.
//
// Usage: node scripts/acceptance/run.mjs [--keep]
// Env: ACCEPT_PORT=<port>  ACCEPT_KEEP=1  ACCEPT_SKIP_BIG=1  ACCEPT_ONLY=SCAN-,SAVE-  (comma-separated ID prefixes)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..', '..');
const REAL_STATE = path.join(os.homedir(), '.git-atlas');
const KEEP = process.argv.includes('--keep') || process.env.ACCEPT_KEEP === '1';
const SKIP_BIG = process.env.ACCEPT_SKIP_BIG === '1';
const ONLY = (process.env.ACCEPT_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const TMP_BASE = process.platform === 'win32' && fs.existsSync('E:/git-atlas-data/tmp') ? 'E:/git-atlas-data/tmp' : os.tmpdir();
const AUTO_MSG_RE = /^保存修改 · \d{1,2}月\d{1,2}日 \d{2}:\d{2}$/;

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const normKey = (p) => {
  const x = path.resolve(p);
  return process.platform === 'win32' ? x.toLowerCase() : x;
};
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const G = {
  tmpDir: '', stateDir: '', isoHome: '', emptyGitconfig: '', traceFile: '',
  fixtureEnv: null, server: null, baseUrl: '', serverLogs: [], port: 0,
};
const F = {};
const S = {};
let checks = [];
let currentSection = '';

class Skip extends Error {}
const skip = (reason) => { throw new Skip(reason); };

function section(name) {
  currentSection = name;
}
function check(id, desc, fn) {
  checks.push({ id, desc, fn, section: currentSection });
}

// ---------- git helpers ----------
function cleanEnv() {
  const env = {};
  const strip = /^(GIT_AUTHOR_|GIT_COMMITTER_|GIT_CONFIG_|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|GIT_OBJECT_DIRECTORY$|GIT_ALTERNATE_OBJECT_DIRECTORIES$|EMAIL$|GIT_ATLAS_HOME$)/i;
  for (const [k, v] of Object.entries(process.env)) {
    if (!strip.test(k)) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = G.emptyGitconfig;
  env.GIT_CONFIG_SYSTEM = G.emptyGitconfig;
  env.HOME = G.isoHome;
  env.USERPROFILE = G.isoHome;
  return env;
}
function fixtureEnv() {
  return {
    ...cleanEnv(),
    GIT_AUTHOR_NAME: 'Acceptance QA',
    GIT_AUTHOR_EMAIL: 'acceptance@example.invalid',
    GIT_COMMITTER_NAME: 'Acceptance QA',
    GIT_COMMITTER_EMAIL: 'acceptance@example.invalid',
  };
}
function fixtureGit(cwd, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, env: G.fixtureEnv, encoding: 'utf8', windowsHide: true, timeout: 180000,
  });
  if (r.error) throw new Error('git ' + args.join(' ') + ' spawn error: ' + r.error.message);
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error('git ' + args.join(' ') + ' failed (' + r.status + '): ' + (r.stderr || '').trim().slice(0, 800));
  }
  return { code: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function gitClean(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, env: cleanEnv(), encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return { code: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
const headOf = (dir) => fixtureGit(dir, ['rev-parse', 'HEAD']).stdout;
const porcelain = (dir) => fixtureGit(dir, ['status', '--porcelain=v2']).stdout;
const stagedNames = (dir) => fixtureGit(dir, ['diff', '--cached', '--name-only']).stdout.split(/\r?\n/).filter(Boolean);
const commitCount = (dir) => Number(fixtureGit(dir, ['rev-list', '--count', 'HEAD']).stdout || '0');
function mkDir(p) { fs.mkdirSync(p, { recursive: true }); }
function writeFile(repo, rel, content) { fs.writeFileSync(path.join(repo, ...rel.split('/')), content); }
function initRepo(dir, opts = {}) {
  const { branch = 'main', bare = false, localIdentity = true, initialFile = 'README.md', initialContent = 'base\n', commit = true } = opts;
  mkDir(path.dirname(dir));
  if (bare) {
    fixtureGit(path.dirname(dir), ['init', '--bare', '-b', branch, dir]);
    return dir;
  }
  mkDir(dir);
  fixtureGit(dir, ['init', '-b', branch]);
  if (localIdentity) {
    fixtureGit(dir, ['config', 'core.autocrlf', 'false']);
    fixtureGit(dir, ['config', 'user.name', 'Acceptance QA']);
    fixtureGit(dir, ['config', 'user.email', 'acceptance@example.invalid']);
  }
  if (commit) {
    if (initialFile) {
      writeFile(dir, initialFile, initialContent);
      fixtureGit(dir, ['add', '-A']);
      fixtureGit(dir, ['commit', '--no-verify', '-m', 'base commit']);
    }
  }
  return dir;
}
function writeHook(repo, name, body) {
  const hooksDir = path.join(repo, '.git', 'hooks');
  mkDir(hooksDir);
  const p = path.join(hooksDir, name);
  fs.writeFileSync(p, '#!/bin/sh\n' + body);
  try { fs.chmodSync(p, 0o755); } catch { /* windows */ }
  return p;
}
function makePushedRepo(name, remoteName) {
  const remote = path.join(G.tmpDir, 'catalog', 'push', remoteName + '.git');
  mkDir(path.dirname(remote));
  fixtureGit(path.dirname(remote), ['init', '--bare', '-b', 'main', remote]);
  const repo = path.join(G.tmpDir, 'catalog', 'push', name);
  initRepo(repo);
  writeFile(repo, 'a.txt', 'a\n');
  fixtureGit(repo, ['add', '-A']);
  fixtureGit(repo, ['commit', '--no-verify', '-m', 'add a']);
  fixtureGit(repo, ['remote', 'add', 'origin', remote]);
  fixtureGit(repo, ['push', '-u', 'origin', 'main']);
  return { repo, remote };
}

// ---------- HTTP helpers ----------
function reqInfo(res) {
  let body = '';
  try { body = res.reqBody === undefined ? '' : ' body=' + JSON.stringify(res.reqBody).slice(0, 400); } catch { body = ''; }
  return res.method + ' ' + res.path + body + ' -> HTTP ' + res.status + ' ' + String(res.text || '').slice(0, 900);
}
async function call(method, apiPath, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const init = { method, headers, signal: AbortSignal.timeout(opts.timeoutMs || 60000) };
  if (opts.rawBody !== undefined) {
    init.body = opts.rawBody;
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let r;
  try { r = await fetch(G.baseUrl + apiPath, init); } catch (e) { throw new Error('fetch ' + method + ' ' + apiPath + ' failed: ' + e.message); }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: r.status, headers: r.headers, text, json, method, path: apiPath, reqBody: body };
}
function expectJson(res, status = 200) {
  if (res.status !== status) throw new Error('expected HTTP ' + status + '; got ' + reqInfo(res));
  if (!res.json || typeof res.json !== 'object' || Array.isArray(res.json)) throw new Error('expected JSON object; got ' + reqInfo(res));
  return res.json;
}
function expectErr(res, status, code) {
  if (res.status !== status) throw new Error('expected HTTP ' + status + ' code=' + code + '; got ' + reqInfo(res));
  const b = res.json;
  if (!b || typeof b !== 'object') throw new Error('expected JSON error envelope; got ' + reqInfo(res));
  if (typeof b.error !== 'string' || !b.error.trim()) throw new Error('missing non-empty error string: ' + reqInfo(res));
  if (b.code !== code) throw new Error('expected code ' + code + '; got ' + JSON.stringify(b.code) + ' payload=' + String(res.text).slice(0, 700));
  if (b.stack || /\n\s+at .*:\d+:\d+/.test(String(res.text))) throw new Error('stack leaked: ' + String(res.text).slice(0, 500));
  return b;
}
async function openRepo(p) {
  return expectJson(await call('POST', '/api/repos/open', { path: p }), 200);
}
const qs = (params) => new URLSearchParams(params).toString();
async function getCatalog(refresh) {
  return expectJson(await call('GET', '/api/repos/catalog' + (refresh ? '?refresh=1' : '')), 200);
}
const entryByPath = (view, p) => view.entries.find((e) => normKey(e.path) === normKey(p));
function assertEntryShape(e) {
  assert.ok(e && typeof e === 'object', 'entry missing');
  for (const k of ['path', 'name', 'kind']) assert.equal(typeof e[k], 'string', 'entry.' + k + ' type');
  for (const k of ['exists', 'isRepo', 'bare', 'openable', 'pinned']) assert.equal(typeof e[k], 'boolean', 'entry.' + k + ' type');
  assert.ok(e.lastOpened === null || typeof e.lastOpened === 'number', 'entry.lastOpened type');
  assert.ok(Array.isArray(e.sources) && e.sources.length > 0, 'entry.sources');
  for (const s of e.sources) assert.ok(['recent', 'pinned', 'discovered', 'manual'].includes(s), 'bad source ' + s);
  assert.ok(['worktree', 'bare', 'other', 'missing'].includes(e.kind), 'bad kind ' + e.kind);
  assert.ok(path.isAbsolute(e.path), 'entry path not absolute: ' + e.path);
  if (e.pinnedAt !== undefined) assert.equal(typeof e.pinnedAt, 'number');
  if (e.mtimeMs !== undefined) assert.equal(typeof e.mtimeMs, 'number');
}
function assertCatalogView(v) {
  for (const k of ['entries', 'scanRoots', 'errors']) assert.ok(Array.isArray(v[k]), 'catalog.' + k + ' must be array');
  assert.ok(v.scannedAt === null || typeof v.scannedAt === 'string', 'catalog.scannedAt type');
  assert.equal(typeof v.truncated, 'boolean', 'catalog.truncated type');
  for (const e of v.entries) assertEntryShape(e);
  const keys = v.entries.map((e) => normKey(e.path));
  assert.equal(new Set(keys).size, keys.length, 'catalog has duplicate paths');
  for (const r of v.scanRoots) assert.equal(typeof r, 'string');
  for (const er of v.errors) { assert.equal(typeof er.path, 'string'); assert.equal(typeof er.message, 'string'); }
}
function assertScanShape(st) {
  for (const k of ['scanId', 'roots', 'repos', 'errors']) assert.ok(Array.isArray(st[k]) || k === 'scanId', 'scan.' + k);
  assert.equal(typeof st.scanId, 'string');
  assert.ok(st.scanId.length > 0, 'scanId empty');
  for (const k of ['status']) assert.ok(['running', 'done', 'cancelled'].includes(st[k]), 'scan.status=' + st[k]);
  for (const k of ['visitedDirs', 'skipped', 'added', 'elapsedMs']) assert.equal(typeof st[k], 'number', 'scan.' + k + ' type');
  for (const k of ['complete', 'truncated']) assert.equal(typeof st[k], 'boolean', 'scan.' + k + ' type');
  assert.ok(st.scannedAt === null || typeof st.scannedAt === 'string', 'scan.scannedAt type');
  assert.ok(Array.isArray(st.roots) && st.roots.every((r) => typeof r === 'string'), 'scan.roots');
  assert.ok(Array.isArray(st.errors));
  for (const r of st.repos) {
    assert.equal(typeof r.path, 'string'); assert.equal(typeof r.name, 'string'); assert.equal(typeof r.root, 'string');
    assert.equal(typeof r.mtimeMs, 'number'); assert.ok(r.mtimeMs > 0, 'mtimeMs must be > 0');
    assert.ok(['worktree', 'bare'].includes(r.kind), 'repo.kind=' + r.kind);
    assert.ok(path.isAbsolute(r.path), 'scanned path not absolute: ' + r.path);
    for (const forbidden of ['branch', 'remote', 'dirty', 'status']) assert.ok(!(forbidden in r), 'scan repo leaks ' + forbidden);
  }
}
async function awaitScan(initial, timeoutMs = 45000) {
  let st = initial;
  const t0 = Date.now();
  while (st.status === 'running' && Date.now() - t0 < timeoutMs) {
    await sleep(120);
    st = expectJson(await call('GET', '/api/repos/scan/' + encodeURIComponent(st.scanId)), 200);
  }
  return st;
}
const scanSet = (st) => new Set(st.repos.map((r) => normKey(r.path)));
function scanHas(st, p) { return scanSet(st).has(normKey(p)); }
function scanAssert(st, { has = [], not = [] }) {
  const got = scanSet(st);
  for (const p of has) assert.ok(got.has(normKey(p)), 'expected scan to find ' + p + '; got ' + JSON.stringify([...got]));
  for (const p of not) assert.ok(!got.has(normKey(p)), 'expected scan NOT to find ' + p + '; got ' + JSON.stringify([...got]));
}
function traceSize() { try { return fs.statSync(G.traceFile).size; } catch { return 0; } }
function traceStartsSince(offset) {
  let buf;
  try { buf = fs.readFileSync(G.traceFile); } catch { return { starts: 0, next: 0 }; }
  const slice = buf.subarray(offset).toString('utf8');
  return { starts: (slice.match(/"event"\s*:\s*"start"/g) || []).length, next: buf.length };
}
function realStateFingerprint() {
  const out = {};
  try {
    if (!fs.existsSync(REAL_STATE)) return { _missing: true };
    for (const name of fs.readdirSync(REAL_STATE).sort()) {
      const p = path.join(REAL_STATE, name);
      const st = fs.statSync(p);
      if (st.isFile() && st.size < 2 * 1024 * 1024) out[name] = sha256(fs.readFileSync(p));
      else out[name] = 'nonfile:' + st.size;
    }
  } catch (e) { out._error = String(e.message); }
  return out;
}

// ---------- server ----------
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}
function buildServerEnv(port) {
  const env = cleanEnv();
  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.GIT_ATLAS_HOME = G.stateDir;
  env.GIT_ATLAS_SAVE_LOCK_TIMEOUT_MS = '8000';
  env.GIT_TRACE2_EVENT = G.traceFile.replace(/\\/g, '/');
  env.NO_COLOR = '1';
  return env;
}
async function startServer() {
  let port = process.env.ACCEPT_PORT ? Number(process.env.ACCEPT_PORT) : await getFreePort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port: ' + port);
  if (port === 3210) throw new Error('refusing to use port 3210 (real service port)');
  G.port = port;
  G.baseUrl = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: REPO_ROOT, env: buildServerEnv(port), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  G.server = child;
  child.stdout.on('data', (d) => G.serverLogs.push(String(d)));
  child.stderr.on('data', (d) => G.serverLogs.push(String(d)));
  let exited = null;
  child.on('exit', (code, sig) => { exited = { code, sig }; });
  const t0 = Date.now();
  let lastErr = '';
  while (Date.now() - t0 < 45000) {
    if (exited) throw new Error('server exited before ready (' + JSON.stringify(exited) + '): ' + G.serverLogs.join('').slice(-1500));
    try {
      const r = await fetch(G.baseUrl + '/api/health', { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        const j = await r.json();
        if (j && j.ok === true) return;
      }
    } catch (e) { lastErr = e.message; }
    await sleep(120);
  }
  throw new Error('server did not become ready on ' + G.baseUrl + ': ' + lastErr + ' logs=' + G.serverLogs.join('').slice(-1500));
}
async function stopServer() {
  const child = G.server;
  if (!child) return;
  G.server = null;
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', fin);
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => {
      if (child.exitCode === null && process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
      }
      fin();
    }, 2500);
  });
}
function checkServerAlive() {
  if (G.server && G.server.exitCode !== null) throw new Error('server process exited unexpectedly: code=' + G.server.exitCode + ' logs=' + G.serverLogs.join('').slice(-1200));
}

// ---------- fixtures ----------
async function buildFixtures() {
  const cat = path.join(G.tmpDir, 'catalog');
  mkDir(cat);
  // catalog / save fixtures (outside scan roots)
  F.repoA = initRepo(path.join(cat, 'repoA'));
  writeFile(F.repoA, 'old.txt', 'old\n');
  fixtureGit(F.repoA, ['add', '-A']); fixtureGit(F.repoA, ['commit', '--no-verify', '-m', 'add old']);
  F.repoB = initRepo(path.join(cat, 'repoB'));
  F.repoInc = initRepo(path.join(cat, 'repoInc'), { initialFile: 'tracked.txt', initialContent: 'tracked\n' });
  F.repoMsg = initRepo(path.join(cat, 'repoMsg'));
  F.repoRoot = initRepo(path.join(cat, 'repoRoot'), { commit: false });
  F.repoHook = initRepo(path.join(cat, 'repoHook'));
  F.repoIdentity = initRepo(path.join(cat, 'repoIdentity'), { localIdentity: false });
  F.repoConflict = initRepo(path.join(cat, 'repoConflict'), { initialFile: 'shared.txt', initialContent: 'base\n' });
  F.repoNoRemote = initRepo(path.join(cat, 'repoNoRemote'));
  F.repoDetached = initRepo(path.join(cat, 'repoDetached'));
  F.repoConcurrent = initRepo(path.join(cat, 'repoConcurrent'));
  F.repoSlow = initRepo(path.join(cat, 'repoSlow'));
  F.repoMissing = initRepo(path.join(cat, 'repoMissing'));
  F.plainDir = path.join(cat, 'plainDir'); mkDir(F.plainDir);
  F.plainFile = path.join(cat, 'plain-file.txt'); fs.writeFileSync(F.plainFile, 'not a dir\n');
  F.neverPinned = path.join(cat, 'never-pinned');
  mkDir(path.join(cat, 'many'));
  F.manyRoots = [];
  for (let i = 0; i < 9; i++) { const d = path.join(cat, 'many', 'root' + i); mkDir(d); F.manyRoots.push(d); }

  // push fixtures
  const push1 = makePushedRepo('repoPush', 'remote-push');
  F.repoPush = push1.repo; F.remotePush = push1.remote;
  const push2 = makePushedRepo('repoPush2', 'remote-push2');
  F.repoPush2 = push2.repo; F.remotePush2 = push2.remote;
  writeFile(F.repoPush2, 'b.txt', 'unpushed\n');
  fixtureGit(F.repoPush2, ['add', '-A']); fixtureGit(F.repoPush2, ['commit', '--no-verify', '-m', 'local unpushed']);
  const fail = makePushedRepo('repoFail', 'remote-fail');
  F.repoFail = fail.repo; F.remoteFail = fail.remote;
  F.otherClone = path.join(cat, 'push', 'otherClone');
  fixtureGit(path.join(cat, 'push'), ['clone', F.remoteFail, F.otherClone]);
  fixtureGit(F.otherClone, ['config', 'user.name', 'Other Clone']);
  fixtureGit(F.otherClone, ['config', 'user.email', 'other@example.invalid']);
  writeFile(F.otherClone, 'other.txt', 'remote ahead\n');
  fixtureGit(F.otherClone, ['add', '-A']); fixtureGit(F.otherClone, ['commit', '--no-verify', '-m', 'remote ahead']);
  fixtureGit(F.otherClone, ['push', 'origin', 'main']);
  F.otherHead = headOf(F.otherClone);

  // scan fixtures
  const sc = path.join(G.tmpDir, 'scanning');
  mkDir(sc);
  F.root1 = path.join(sc, 'root1');
  F.projA = initRepo(path.join(F.root1, 'proj-a'), { initialFile: 'a.txt', initialContent: 'a\n', localIdentity: false });
  F.nestedRepo = initRepo(path.join(F.root1, 'proj-a', 'nested-repo'), { commit: false, localIdentity: false });
  F.projB = initRepo(path.join(F.root1, 'proj-b'), { commit: false, localIdentity: false });
  F.wtMain = initRepo(path.join(F.root1, 'wt-main'), { localIdentity: false });
  F.wtLinked = path.join(F.root1, 'wt-linked');
  fixtureGit(F.wtMain, ['worktree', 'add', '-b', 'wt-feature', F.wtLinked]);
  F.bare = path.join(F.root1, 'bare.git'); initRepo(F.bare, { bare: true });
  F.d3 = initRepo(path.join(F.root1, 'chain', 'l1', 'repo-d3'), { commit: false, localIdentity: false });
  F.d4 = initRepo(path.join(F.root1, 'chain', 'l1', 'l2', 'repo-d4'), { commit: false, localIdentity: false });
  F.d5 = initRepo(path.join(F.root1, 'chain', 'l1', 'l2', 'l3', 'repo-d5'), { commit: false, localIdentity: false });
  F.d6 = initRepo(path.join(F.root1, 'chain', 'l1', 'l2', 'l3', 'l4', 'repo-d6'), { commit: false, localIdentity: false });
  // ignored by scanner
  F.ignoredPkg = initRepo(path.join(F.root1, 'node_modules', 'pkg-ignored'), { commit: false, localIdentity: false });
  F.ignoredHidden = initRepo(path.join(F.root1, '.hidden', 'hidden-repo'), { commit: false, localIdentity: false });
  // malformed .git markers
  const bz = path.join(F.root1, 'broken-zero'); mkDir(bz); fs.writeFileSync(path.join(bz, '.git'), '');
  const bh = path.join(F.root1, 'broken-nohead'); mkDir(path.join(bh, '.git', 'objects'));
  const bng = path.join(F.root1, 'broken-nogitdir'); mkDir(bng); fs.writeFileSync(path.join(bng, '.git'), 'this is not a gitdir file\n');
  const bobj = path.join(F.root1, 'broken-no-objects'); mkDir(path.join(bobj, '.git')); fs.writeFileSync(path.join(bobj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  F.brokenDirs = [bz, bh, bng, bobj];
  // root that is itself a repo (with nested child)
  F.rootRepo = initRepo(path.join(sc, 'rootRepo'), { commit: false, localIdentity: false });
  F.rootRepoChild = initRepo(path.join(F.rootRepo, 'child'), { commit: false, localIdentity: false });
  // second root
  F.root2 = path.join(sc, 'root2');
  F.otherRepo = initRepo(path.join(F.root2, 'other-repo'), { commit: false, localIdentity: false });
  // big fixture for busy/cancel/budget (default depth 3: root=0, g=1, h=2, leaf=3 => 1+20+400+8400 = 8821 dirs visited)
  F.bigRoot = path.join(sc, 'bigRoot');
  if (!SKIP_BIG) {
    mkDir(F.bigRoot);
    for (let i = 0; i < 20; i++) {
      const g = path.join(F.bigRoot, 'g' + i); mkDir(g);
      for (let j = 0; j < 20; j++) {
        const h = path.join(g, 'h' + j); mkDir(h);
        for (let k = 0; k < 21; k++) mkDir(path.join(h, 'leaf' + k));
      }
    }
  }
  F.notADir = path.join(sc, 'not-a-dir.txt'); fs.writeFileSync(F.notADir, 'x\n');
}

function registerChecks() {
  // ===== BOOT / CATALOG INITIAL =====
  section('BOOT / CATALOG INITIAL');
  check('CAT-01', 'GET /api/repos initially returns {recent:[],pinned:[]}', async () => {
    const r = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(Array.isArray(r.recent), 'recent array'); assert.ok(Array.isArray(r.pinned), 'pinned array');
    assert.equal(r.recent.length, 0); assert.equal(r.pinned.length, 0);
  });
  check('CAT-02', 'GET /api/repos/catalog initially: empty entries, scanRoots = effectiveRoots() = [homedir] (05 §4.3)', async () => {
    const v = expectJson(await call('GET', '/api/repos/catalog'), 200);
    assertCatalogView(v);
    assert.deepEqual(v.entries, []); assert.equal(v.scannedAt, null);
    assert.deepEqual(v.scanRoots.map(normKey), [normKey(G.isoHome)], 'empty state scanRoots should derive [homedir] per 05 §4.3 (not persisted)');
    assert.equal(v.truncated, false); assert.deepEqual(v.errors, []);
  });

  // ===== SCAN =====
  section('SCAN / DISCOVERY');
  check('SCAN-01', 'quick scan default: finds normal/bare/worktree(gitfile)/depth-3, stops at repos, ignores broken/ignored/depth>3', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.root1], waitMs: 10000 }), 200));
    assertScanShape(st);
    assert.equal(st.status, 'done'); assert.equal(st.complete, true); assert.equal(st.truncated, false);
    assert.equal(st.scannedAt === null, false); assert.ok(typeof st.stoppedBy === 'undefined', 'stoppedBy should be absent: ' + st.stoppedBy);
    assert.ok(st.repos.length === 6, 'quick expected 6 repos, got ' + st.repos.length + ': ' + JSON.stringify(st.repos.map((r) => r.path)));
    scanAssert(st, { has: [F.projA, F.projB, F.wtMain, F.wtLinked, F.bare, F.d3], not: [F.nestedRepo, F.d4, F.d5, F.d6, F.ignoredPkg, F.ignoredHidden, ...F.brokenDirs] });
    for (const r of st.repos) {
      if (normKey(r.path) === normKey(F.bare)) assert.equal(r.kind, 'bare'); else assert.equal(r.kind, 'worktree');
      if (normKey(r.path) !== normKey(F.bare)) assert.equal(r.name, path.basename(r.path), 'name must be basename for ' + r.path);
      assert.equal(normKey(r.root), normKey(F.root1), 'root mismatch for ' + r.path);
    }
    S.quickScanId = st.scanId;
  });
  check('SCAN-02', 'GET /api/repos/scan/:id returns the terminal scan; unknown id -> 404 SCAN_NOT_FOUND', async () => {
    const st = expectJson(await call('GET', '/api/repos/scan/' + encodeURIComponent(S.quickScanId)), 200);
    assert.equal(st.scanId, S.quickScanId); assert.equal(st.status, 'done');
    expectErr(await call('GET', '/api/repos/scan/no-such-scan-id'), 404, 'SCAN_NOT_FOUND');
  });
  check('SCAN-03', 'full scan default depth 5: descends into repos (nested), finds depth 3/4/5, not depth 6', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.root1], mode: 'full', waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true); assert.equal(st.truncated, false);
    assert.ok(st.repos.length === 9, 'full depth5 expected 9 repos, got ' + st.repos.length + ': ' + JSON.stringify(st.repos.map((r) => r.path)));
    scanAssert(st, { has: [F.projA, F.nestedRepo, F.projB, F.wtMain, F.wtLinked, F.bare, F.d3, F.d4, F.d5], not: [F.d6, F.ignoredPkg, F.ignoredHidden, ...F.brokenDirs] });
  });
  check('SCAN-04', 'full scan explicit depth 6 finds repo-d6', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.root1], mode: 'full', depth: 6, waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true); assert.equal(st.truncated, false);
    scanAssert(st, { has: [F.d6, F.d5, F.nestedRepo], not: [F.ignoredPkg, F.ignoredHidden, ...F.brokenDirs] });
  });
  check('SCAN-05', 'explicit roots union with persisted scanRoots; quick scan of rootRepo emits root, not child (root1 still scanned)', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.rootRepo], waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true);
    const roots = new Set(st.roots.map(normKey));
    for (const r of [F.root1, F.rootRepo]) assert.ok(roots.has(normKey(r)), 'explicit roots merge with persisted roots; got ' + JSON.stringify(st.roots));
    assert.equal(st.repos.length, 7, 'expected rootRepo + root1 quick set (6) = 7, got ' + JSON.stringify(st.repos.map((r) => r.path)));
    scanAssert(st, { has: [F.rootRepo, F.projA, F.projB, F.wtMain, F.wtLinked, F.bare, F.d3], not: [F.rootRepoChild, F.nestedRepo, F.d4, F.d5, F.d6] });
    assert.equal(st.repos.find((r) => normKey(r.path) === normKey(F.rootRepo)).kind, 'worktree');
  });
  check('SCAN-06', 'explicit roots union: full scan of rootRepo emits root + child; root1 full depth5 included', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.rootRepo], mode: 'full', waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true);
    assert.equal(st.repos.length, 11, 'expected root1 full5 (9) + rootRepo + child (2) = 11, got ' + JSON.stringify(st.repos.map((r) => r.path)));
    scanAssert(st, { has: [F.rootRepo, F.rootRepoChild, F.projA, F.nestedRepo, F.d3, F.d4, F.d5], not: [F.d6, F.ignoredPkg, F.ignoredHidden] });
  });
  check('SCAN-07', 'explicit root2 unions with persisted roots; quick scan returns root1(6)+rootRepo(1)+root2(1)=8 and persists all three', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.root2], waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true);
    assert.equal(st.repos.length, 8, 'expected root1 quick(6)+rootRepo(1)+otherRepo(1)=8, got ' + JSON.stringify(st.repos.map((r) => r.path)));
    scanAssert(st, { has: [F.otherRepo, F.rootRepo, F.projA, F.projB, F.wtMain, F.wtLinked, F.bare, F.d3], not: [F.nestedRepo, F.d4, F.d5, F.d6, F.rootRepoChild] });
    const v = await getCatalog();
    assertCatalogView(v);
    const roots = new Set(v.scanRoots.map(normKey));
    for (const r of [F.root1, F.root2, F.rootRepo]) assert.ok(roots.has(normKey(r)), 'missing persisted scan root ' + r + ' in ' + JSON.stringify(v.scanRoots));
  });
  check('SCAN-08', 'bad root matrix -> 400 BAD_ROOT (relative, missing, file, traversal)', async () => {
    const before = await getCatalog();
    const cases = ['relative/scan-root', path.join(G.tmpDir, 'no-such-root'), F.notADir, path.join('..', '..', 'Windows')];
    for (const r of cases) expectErr(await call('POST', '/api/repos/scan', { roots: [r], waitMs: 0 }), 400, 'BAD_ROOT');
    const after = await getCatalog();
    assert.deepEqual(after.scanRoots, before.scanRoots, 'invalid roots must not alter scanRoots');
  });
  check('SCAN-09', 'disallowed root matrix -> 400 ROOT_NOT_ALLOWED (drive root/system dirs/UNC/device paths)', async () => {
    let cases;
    if (process.platform === 'win32') {
      cases = ['C:\\', 'C:/Windows/', 'c:\\windows\\System32', 'C:\\Program Files', '\\\\server\\share', '\\\\?\\C:\\x', '\\\\.\\C:\\x'];
    } else {
      cases = ['/', '/etc', '/usr', '/proc'];
    }
    for (const r of cases) expectErr(await call('POST', '/api/repos/scan', { roots: [r], waitMs: 0 }), 400, 'ROOT_NOT_ALLOWED');
  });
  check('SCAN-10', '9 roots -> TOO_MANY_ROOTS; bad mode/depth/waitMs/roots type -> BAD_REQUEST; no scanRoots mutation', async () => {
    const before = await getCatalog();
    expectErr(await call('POST', '/api/repos/scan', { roots: F.manyRoots, waitMs: 0 }), 400, 'TOO_MANY_ROOTS');
    expectErr(await call('POST', '/api/repos/scan', { roots: [F.root1], mode: 'bogus', waitMs: 0 }), 400, 'BAD_REQUEST');
    for (const d of [-1, 7, 1.5, '3']) expectErr(await call('POST', '/api/repos/scan', { roots: [F.root1], depth: d, waitMs: 0 }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/scan', { roots: [F.root1], waitMs: 'abc' }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/scan', { roots: F.root1, waitMs: 0 }), 400, 'BAD_REQUEST');
    const after = await getCatalog();
    assert.deepEqual(after.scanRoots, before.scanRoots, 'invalid requests must not alter scanRoots');
    assert.equal(after.scannedAt, before.scannedAt, 'invalid requests must not alter scannedAt');
  });
  check('SCAN-11', 'POST /scan omitted roots uses persisted scanRoots; full depth6 completes with all fixtures', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { mode: 'full', depth: 6, waitMs: 10000 }), 200));
    assert.equal(st.status, 'done'); assert.equal(st.complete, true); assert.equal(st.truncated, false);
    const roots = new Set(st.roots.map(normKey));
    for (const r of [F.root1, F.root2, F.rootRepo]) assert.ok(roots.has(normKey(r)), 'omitted roots should use persisted roots; got ' + JSON.stringify(st.roots));
    scanAssert(st, { has: [F.projA, F.nestedRepo, F.wtMain, F.wtLinked, F.bare, F.d3, F.d4, F.d5, F.d6, F.rootRepo, F.rootRepoChild, F.otherRepo], not: [F.ignoredPkg, F.ignoredHidden, ...F.brokenDirs] });
    const v = await getCatalog();
    assertCatalogView(v);
    assert.equal(v.scannedAt, st.scannedAt, 'catalog.scannedAt should match last done scan');
    assert.equal(v.truncated, false); assert.deepEqual(v.errors, []);
  });
  check('SCAN-12', 'scan + GET catalog ran 0 git processes (GIT_TRACE2_EVENT start events)', async () => {
    const { starts } = traceStartsSince(S.traceOffset);
    assert.equal(starts, 0, 'expected 0 git invocations during scan/catalog, trace2 recorded ' + starts);
  });
  check('SCAN-13', 'discovered-only repo passes requireRepo (status 200)', async () => {
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.root1], mode: 'full', depth: 6, waitMs: 10000 }), 200));
    assert.equal(st.status, 'done');
    const status = expectJson(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.d4)), 200);
    assert.ok(status && status.repo, 'status.repo missing');
  });
  check('SCAN-14', 'single active scan: same params reused:true, different params 409 SCAN_BUSY, DELETE cancels without merge', async () => {
    if (SKIP_BIG) skip('ACCEPT_SKIP_BIG=1');
    const beforeCat = await getCatalog();
    const first = expectJson(await call('POST', '/api/repos/scan', { roots: [F.bigRoot], waitMs: 0 }), 200);
    assertScanShape(first);
    if (first.status !== 'running') skip('big scan completed before reuse probe (status=' + first.status + ')');
    assert.equal(first.complete, false); assert.equal(first.scannedAt, null);
    const second = expectJson(await call('POST', '/api/repos/scan', { roots: [F.bigRoot], waitMs: 0 }), 200);
    if (second.status !== 'running') skip('big scan completed before reuse probe (second status=' + second.status + ')');
    assert.equal(second.scanId, first.scanId, 'same params must reuse active scan'); assert.equal(second.reused, true);
    const busy = expectErr(await call('POST', '/api/repos/scan', { roots: [F.bigRoot], depth: 1, waitMs: 0 }), 409, 'SCAN_BUSY');
    assert.equal(busy.scanId, first.scanId, 'SCAN_BUSY must carry active scanId');
    const live = expectJson(await call('GET', '/api/repos/scan/' + encodeURIComponent(first.scanId)), 200);
    assert.ok(live.status === 'running' || live.status === 'done');
    const del = await call('DELETE', '/api/repos/scan/' + encodeURIComponent(first.scanId));
    const d = expectJson(del, 200);
    if (d.status === 'cancelled') {
      assert.equal(d.complete, false); assert.equal(d.truncated, true); assert.equal(d.stoppedBy, 'cancelled');
      assert.equal(d.scannedAt, null); assert.equal(d.added, 0);
      const got = expectJson(await call('GET', '/api/repos/scan/' + encodeURIComponent(first.scanId)), 200);
      assert.equal(got.status, 'cancelled');
      const afterCat = await getCatalog();
      assert.equal(afterCat.scannedAt, beforeCat.scannedAt, 'cancelled scan must not update lastScan.scannedAt');
      assert.equal(afterCat.truncated, beforeCat.truncated, 'cancelled scan must not update lastScan.truncated');
    } else {
      assert.equal(d.status, 'done', 'DELETE should return cancelled or already-done state; got ' + JSON.stringify(d).slice(0, 300));
    }
    // ensure the active slot is free again once terminal
    for (let i = 0; i < 100; i++) {
      const cur = expectJson(await call('GET', '/api/repos/scan/' + encodeURIComponent(first.scanId)), 200);
      if (cur.status !== 'running') break;
      await sleep(100);
    }
  });
  check('SCAN-15', 'budget maxDirs=8000: done + complete:false + truncated:true + stoppedBy:maxDirs, catalog reflects truncated lastScan', async () => {
    if (SKIP_BIG) skip('ACCEPT_SKIP_BIG=1');
    const st = await awaitScan(expectJson(await call('POST', '/api/repos/scan', { roots: [F.bigRoot], waitMs: 10000 }), 200));
    assertScanShape(st);
    assert.equal(st.status, 'done'); assert.equal(st.complete, false); assert.equal(st.truncated, true);
    assert.equal(st.stoppedBy, 'maxDirs', 'expected stoppedBy=maxDirs; visitedDirs=' + st.visitedDirs);
    assert.ok(st.visitedDirs <= 8001, 'visitedDirs should respect 8000 budget (+1 probe): ' + st.visitedDirs);
    assert.ok(typeof st.scannedAt === 'string' && st.scannedAt.length > 0);
    const v = await getCatalog();
    assert.equal(v.truncated, true, 'catalog.truncated should reflect truncated scan');
    assert.equal(v.scannedAt, st.scannedAt, 'catalog.scannedAt should be updated by done (truncated) scan');
  });
  check('SCAN-16', 'scan-roots/remove bigRoot cleans persisted root without disturbing other roots', async () => {
    if (SKIP_BIG) skip('ACCEPT_SKIP_BIG=1');
    const r = expectJson(await call('POST', '/api/repos/scan-roots/remove', { root: F.bigRoot }), 200);
    assert.equal(r.ok, true); assert.ok(Array.isArray(r.scanRoots));
    const roots = new Set(r.scanRoots.map(normKey));
    assert.ok(!roots.has(normKey(F.bigRoot)), 'bigRoot should be removed');
    for (const x of [F.root1, F.root2, F.rootRepo]) assert.ok(roots.has(normKey(x)), 'other root lost: ' + x);
    const v = await getCatalog();
    assert.deepEqual(new Set(v.scanRoots.map(normKey)), roots);
  });

  // ===== CATALOG / PIN / REGISTRY =====
  section('CATALOG / PIN / REMOVE-RECENT / REQUIRE-REPO');
  check('CAT-03', 'open repoA -> recent + catalog entry (recent source, worktree, openable)', async () => {
    const r = await openRepo(F.repoA);
    assert.ok(r.repo && r.status, 'open response must be {repo,status}');
    assert.equal(normKey(r.repo.path), normKey(F.repoA));
    const repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.equal(repos.recent.length, 1); assert.equal(normKey(repos.recent[0].path), normKey(F.repoA));
    assert.equal(repos.pinned.length, 0);
    const v = await getCatalog(); assertCatalogView(v);
    const e = entryByPath(v, F.repoA); assert.ok(e, 'repoA missing from catalog');
    assert.equal(e.pinned, false); assert.equal(e.kind, 'worktree'); assert.equal(e.bare, false);
    assert.equal(e.exists, true); assert.equal(e.isRepo, true); assert.equal(e.openable, true);
    assert.equal(typeof e.lastOpened, 'number'); assert.deepEqual(e.sources, ['recent']);
    assert.ok(!('branch' in e) && !('dirty' in e), 'catalog must not leak branch/dirty');
  });
  check('CAT-04', 'pin repoA -> {ok:true,entry pinned}, appears in GET /api/repos.pinned + catalog pinned block', async () => {
    const r = expectJson(await call('POST', '/api/repos/pin', { path: F.repoA }), 200);
    assert.equal(r.ok, true); assertEntryShape(r.entry);
    assert.equal(r.entry.pinned, true); assert.equal(typeof r.entry.pinnedAt, 'number');
    assert.ok(r.entry.sources.includes('recent') && r.entry.sources.includes('pinned'), 'sources=' + JSON.stringify(r.entry.sources));
    const repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.equal(repos.pinned.length, 1); assert.equal(normKey(repos.pinned[0].path), normKey(F.repoA));
    assert.equal(typeof repos.pinned[0].name, 'string'); assert.equal(typeof repos.pinned[0].pinnedAt, 'number');
    assert.ok(repos.recent.some((x) => normKey(x.path) === normKey(F.repoA)), 'pinned repo may also remain in recent');
  });
  check('CAT-05', 'pin validation: missing/plain dir/file/relative/bare/empty/non-string -> 400 BAD_REQUEST, no state change', async () => {
    const before = expectJson(await call('GET', '/api/repos'), 200).pinned;
    const bads = [
      { path: path.join(G.tmpDir, 'catalog', 'nope-pin') },
      { path: F.plainDir },
      { path: F.plainFile },
      { path: 'catalog/repoB' },
      { path: F.bare },
      {},
      { path: '' },
      { path: 123 },
    ];
    for (const b of bads) expectErr(await call('POST', '/api/repos/pin', b), 400, 'BAD_REQUEST');
    const after = expectJson(await call('GET', '/api/repos'), 200).pinned;
    assert.deepEqual(after, before, 'failed pin calls must not change pinned list');
  });
  check('CAT-06', 'multi-source dedupe: open+pin proj-a -> single entry with recent+pinned+discovered', async () => {
    await sleep(25);
    await openRepo(F.projA);
    const r = expectJson(await call('POST', '/api/repos/pin', { path: F.projA }), 200);
    assert.equal(r.ok, true); assert.equal(r.entry.pinned, true);
    for (const s of ['recent', 'pinned', 'discovered']) assert.ok(r.entry.sources.includes(s), 'proj-a sources missing ' + s + ': ' + JSON.stringify(r.entry.sources));
    assert.equal(typeof r.entry.lastOpened, 'number'); assert.equal(typeof r.entry.pinnedAt, 'number');
    const v = await getCatalog(); assertCatalogView(v);
    const matches = v.entries.filter((e) => normKey(e.path) === normKey(F.projA));
    assert.equal(matches.length, 1, 'duplicate entries for proj-a');
  });
  check('CAT-07', 'bare repo in catalog: kind bare, isRepo false, bare true, openable false; browse recent excludes discovered-only', async () => {
    await sleep(25);
    const r = expectJson(await call('POST', '/api/repos/pin', { path: F.projB }), 200);
    assert.equal(r.entry.pinned, true);
    const v = await getCatalog(); assertCatalogView(v);
    const bare = entryByPath(v, F.bare); assert.ok(bare, 'bare.git missing from catalog');
    assert.equal(bare.kind, 'bare'); assert.equal(bare.exists, true); assert.equal(bare.isRepo, false);
    assert.equal(bare.bare, true); assert.equal(bare.openable, false); assert.deepEqual(bare.sources, ['discovered']);
    assert.equal(bare.pinned, false); assert.equal(bare.lastOpened, null);
    const repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(!repos.recent.some((x) => normKey(x.path) === normKey(F.otherRepo)), 'discovered-only repo must not be in recent');
    assert.ok(!repos.pinned.some((x) => normKey(x.path) === normKey(F.otherRepo)), 'discovered-only repo must not be in pinned');
    // opening a bare repo must fail 400
    const openBare = await call('POST', '/api/repos/open', { path: F.bare });
    assert.equal(openBare.status, 400, 'open bare should be 400: ' + reqInfo(openBare));
    assert.equal(typeof openBare.json?.error, 'string');
  });
  check('PIN-01', 'catalog ordering: pinned (pinnedAt desc) -> recent-only (lastOpened desc) -> discovered-only (zh-CN name asc)', async () => {
    await openRepo(F.repoB); // recent-only
    const v = await getCatalog(); assertCatalogView(v);
    const idx = (p) => v.entries.findIndex((e) => normKey(e.path) === normKey(p));
    assert.ok(idx(F.projB) < idx(F.projA) && idx(F.projA) < idx(F.repoA), 'pinned order should be proj-b, proj-a, repoA; got ' + JSON.stringify(v.entries.filter((e) => e.pinned).map((e) => e.path)));
    assert.ok(idx(F.repoA) < idx(F.repoB), 'recent-only repoB must come after pinned block');
    assert.ok(idx(F.repoB) < idx(F.otherRepo), 'recent-only must come before discovered-only');
    const pinned = v.entries.filter((e) => e.pinned);
    for (let i = 1; i < pinned.length; i++) assert.ok(pinned[i - 1].pinnedAt >= pinned[i].pinnedAt, 'pinnedAt must be non-increasing');
    assert.equal(pinned.length, 3, 'expected 3 pinned entries: ' + JSON.stringify(pinned.map((e) => e.path)));
    for (let i = 0; i < pinned.length; i++) assert.equal(v.entries[i].pinned, true, 'pinned block must occupy the prefix');
    const rest = v.entries.slice(pinned.length);
    const recentOnly = rest.filter((e) => e.sources.includes('recent'));
    const discoveredOnly = rest.filter((e) => e.sources.length === 1 && e.sources[0] === 'discovered');
    assert.equal(recentOnly.length + discoveredOnly.length, rest.length, 'non-pinned entries must be recent-only or discovered-only');
    assert.equal(recentOnly.length, 1); assert.equal(normKey(recentOnly[0].path), normKey(F.repoB));
    for (const e of discoveredOnly) assert.equal(e.pinned, false);
    const names = discoveredOnly.map((e) => e.name);
    const expected = [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    assert.deepEqual(names, expected, 'discovered-only block must be sorted by zh-CN name');
  });
  check('PIN-02', 'GET /api/repos shape: recent sorted lastOpened desc, pinned sorted pinnedAt desc, no discovered-only leak', async () => {
    const r = expectJson(await call('GET', '/api/repos'), 200);
    for (let i = 1; i < r.recent.length; i++) assert.ok(r.recent[i - 1].lastOpened >= r.recent[i].lastOpened, 'recent not sorted by lastOpened desc');
    for (const x of r.recent) { assert.equal(typeof x.path, 'string'); assert.equal(typeof x.name, 'string'); assert.equal(typeof x.lastOpened, 'number'); assert.equal(typeof x.exists, 'boolean'); }
    for (let i = 1; i < r.pinned.length; i++) assert.ok(r.pinned[i - 1].pinnedAt >= r.pinned[i].pinnedAt, 'pinned not sorted by pinnedAt desc');
    for (const x of r.pinned) { assert.equal(typeof x.path, 'string'); assert.equal(typeof x.name, 'string'); assert.equal(typeof x.pinnedAt, 'number'); }
    const recent = new Set(r.recent.map((x) => normKey(x.path)));
    assert.ok(recent.has(normKey(F.repoB)) && recent.has(normKey(F.projA)) && recent.has(normKey(F.repoA)));
    assert.ok(!recent.has(normKey(F.otherRepo)));
    const pinned = new Set(r.pinned.map((x) => normKey(x.path)));
    assert.ok(pinned.has(normKey(F.repoA)) && pinned.has(normKey(F.projA)) && pinned.has(normKey(F.projB)));
    assert.ok(!pinned.has(normKey(F.otherRepo)));
  });
  check('CAT-08', 'unpin: existing+recent -> entry stays pinned:false; repeat idempotent; unknown -> entry:null; invalid -> 400', async () => {
    const r1 = expectJson(await call('POST', '/api/repos/unpin', { path: F.repoA }), 200);
    assert.equal(r1.ok, true); assertEntryShape(r1.entry);
    assert.equal(r1.entry.pinned, false); assert.deepEqual(r1.entry.sources, ['recent']);
    assert.equal(r1.entry.pinnedAt, undefined, 'pinnedAt should be dropped/absent after unpin');
    const r2 = expectJson(await call('POST', '/api/repos/unpin', { path: F.repoA }), 200);
    assert.equal(r2.ok, true); assert.ok(r2.entry && r2.entry.pinned === false, 'idempotent unpin should return non-null entry for recent repo');
    const r3 = expectJson(await call('POST', '/api/repos/unpin', { path: F.neverPinned }), 200);
    assert.equal(r3.ok, true); assert.equal(r3.entry, null, 'unpin unknown path -> entry:null');
    expectErr(await call('POST', '/api/repos/unpin', {}), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/unpin', { path: '' }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/unpin', { path: 123 }), 400, 'BAD_REQUEST');
  });
  check('CAT-09', 'pinned missing repo lifecycle: exists:false kind:missing pinned:true; open 400; unpin -> null; disappears', async () => {
    const pin = expectJson(await call('POST', '/api/repos/pin', { path: F.repoMissing }), 200);
    assert.equal(pin.entry.pinned, true);
    fs.rmSync(F.repoMissing, { recursive: true, force: true });
    const v = await getCatalog(true);
    const e = entryByPath(v, F.repoMissing); assert.ok(e, 'missing pinned repo must remain listed');
    assert.equal(e.exists, false); assert.equal(e.kind, 'missing'); assert.equal(e.isRepo, false);
    assert.equal(e.bare, false); assert.equal(e.openable, false); assert.equal(e.pinned, true);
    assert.ok(e.sources.includes('pinned')); assert.equal(typeof e.pinnedAt, 'number');
    const openRes = await call('POST', '/api/repos/open', { path: F.repoMissing });
    assert.equal(openRes.status, 400, 'open missing dir must be 400: ' + reqInfo(openRes));
    assert.equal(typeof openRes.json?.error, 'string');
    const u = expectJson(await call('POST', '/api/repos/unpin', { path: F.repoMissing }), 200);
    assert.equal(u.ok, true); assert.equal(u.entry, null, 'unpinned missing repo with no other source should return entry:null');
    const v2 = await getCatalog(true);
    assert.equal(entryByPath(v2, F.repoMissing), undefined, 'missing pinned entry should disappear after unpin');
    const repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(!repos.pinned.some((x) => normKey(x.path) === normKey(F.repoMissing)));
  });
  check('CAT-10', 'remove-recent: repoB gone; requireRepo then 400 REPO_NOT_OPEN; invalid 400; unknown idempotent; reopen restores', async () => {
    assert.ok(expectJson(await call('GET', '/api/repos'), 200).recent.some((x) => normKey(x.path) === normKey(F.repoB)));
    const r = expectJson(await call('POST', '/api/repos/remove-recent', { path: F.repoB }), 200);
    assert.equal(r.ok, true);
    const repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(!repos.recent.some((x) => normKey(x.path) === normKey(F.repoB)));
    assert.equal(entryByPath(await getCatalog(), F.repoB), undefined, 'repoB should vanish from catalog after forget');
    expectErr(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.repoB)), 400, 'REPO_NOT_OPEN');
    expectErr(await call('POST', '/api/worktree/save', { repo: F.repoB, message: 'x' }), 400, 'REPO_NOT_OPEN');
    expectErr(await call('POST', '/api/repos/remove-recent', {}), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/remove-recent', { path: 123 }), 400, 'BAD_REQUEST');
    const unk = expectJson(await call('POST', '/api/repos/remove-recent', { path: F.neverPinned }), 200);
    assert.equal(unk.ok, true);
    await openRepo(F.repoB);
    const e = entryByPath(await getCatalog(), F.repoB); assert.ok(e); assert.ok(e.sources.includes('recent'));
  });
  check('CAT-11', 'remove-recent also clears pin; discovered source survives; sole recent repo becomes REPO_NOT_OPEN', async () => {
    // proj-a currently recent+pinned+discovered -> forget leaves discovered
    expectJson(await call('POST', '/api/repos/remove-recent', { path: F.projA }), 200);
    let repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(!repos.recent.some((x) => normKey(x.path) === normKey(F.projA)));
    assert.ok(!repos.pinned.some((x) => normKey(x.path) === normKey(F.projA)));
    let e = entryByPath(await getCatalog(), F.projA);
    assert.ok(e, 'proj-a should survive as discovered');
    assert.equal(e.pinned, false); assert.deepEqual(e.sources, ['discovered']); assert.equal(e.lastOpened, null);
    expectJson(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.projA)), 200);
    // repoA: recent-only -> pin it -> forget removes recent AND pin, no discovered -> gone, requireRepo fails
    expectJson(await call('POST', '/api/repos/pin', { path: F.repoA }), 200);
    expectJson(await call('POST', '/api/repos/remove-recent', { path: F.repoA }), 200);
    e = entryByPath(await getCatalog(), F.repoA);
    assert.equal(e, undefined, 'repoA should vanish after forgetting its last recent+pin sources');
    repos = expectJson(await call('GET', '/api/repos'), 200);
    assert.ok(!repos.recent.some((x) => normKey(x.path) === normKey(F.repoA)));
    assert.ok(!repos.pinned.some((x) => normKey(x.path) === normKey(F.repoA)));
    expectErr(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.repoA)), 400, 'REPO_NOT_OPEN');
  });
  check('CAT-12', 'init bare:true -> 400 BAD_REQUEST with no dir/registry side effect; bad open dirs -> 400', async () => {
    const newBare = path.join(G.tmpDir, 'catalog', 'init-bare-new');
    const before = expectJson(await call('GET', '/api/repos'), 200);
    const e = expectErr(await call('POST', '/api/repos/init', { path: newBare, bare: true }), 400, 'BAD_REQUEST');
    assert.ok(!fs.existsSync(newBare), 'init bare:true must not create the directory');
    const after = expectJson(await call('GET', '/api/repos'), 200);
    assert.deepEqual(after.recent, before.recent); assert.deepEqual(after.pinned, before.pinned);
    const op1 = await call('POST', '/api/repos/open', { path: F.plainDir });
    assert.equal(op1.status, 400, 'open non-repo dir must be 400: ' + reqInfo(op1));
    const op2 = await call('POST', '/api/repos/open', { path: path.join(G.tmpDir, 'catalog', 'does-not-exist') });
    assert.equal(op2.status, 400, 'open missing dir must be 400: ' + reqInfo(op2));
  });
  check('CAT-13', 'persistence files: repos.json is v1 array; catalog.json is version 2 with pinned/discovered/scanRoots/lastScan', async () => {
    const reposRaw = fs.readFileSync(path.join(G.stateDir, 'repos.json'), 'utf8');
    const repos = JSON.parse(reposRaw);
    assert.ok(Array.isArray(repos), 'repos.json must remain a top-level array');
    assert.ok(repos.length <= 50, 'repos.json max 50');
    for (const x of repos) { assert.equal(typeof x.path, 'string'); assert.equal(typeof x.name, 'string'); assert.equal(typeof x.lastOpened, 'number'); }
    const catRaw = fs.readFileSync(path.join(G.stateDir, 'catalog.json'), 'utf8');
    const cat = JSON.parse(catRaw);
    assert.equal(cat.version, 2, 'catalog.version');
    assert.ok(Array.isArray(cat.pinned) && Array.isArray(cat.discovered) && Array.isArray(cat.scanRoots), 'catalog arrays');
    assert.ok('lastScan' in cat, 'catalog.lastScan key');
    assert.ok(cat.lastScan === null || (typeof cat.lastScan === 'object' && typeof cat.lastScan.scannedAt === 'string' && typeof cat.lastScan.complete === 'boolean' && typeof cat.lastScan.truncated === 'boolean' && Array.isArray(cat.lastScan.errors)), 'catalog.lastScan shape');
    for (const p of cat.pinned) { assert.equal(typeof p.path, 'string'); assert.equal(typeof p.name, 'string'); assert.equal(typeof p.pinnedAt, 'number'); }
    for (const d of cat.discovered) { assert.equal(typeof d.path, 'string'); assert.equal(typeof d.name, 'string'); assert.equal(typeof d.mtimeMs, 'number'); assert.equal(typeof d.discoveredAt, 'number'); assert.equal(typeof d.scanRoot, 'string'); }
    const v = await getCatalog();
    assert.deepEqual(new Set(cat.scanRoots.map(normKey)), new Set(v.scanRoots.map(normKey)), 'catalog.json scanRoots must match API');
    if (cat.lastScan) { assert.equal(v.scannedAt, cat.lastScan.scannedAt); assert.equal(v.truncated, cat.lastScan.truncated); }
  });
  check('CAT-14', 'scan-roots/remove root1: drops discovered-only under root1, keeps recent/pinned, root2 untouched, requireRepo updated', async () => {
    // re-open proj-a (recent) and keep proj-b pinned as preserved items under root1
    await openRepo(F.projA);
    const before = await getCatalog(); assertCatalogView(before);
    const r = expectJson(await call('POST', '/api/repos/scan-roots/remove', { root: F.root1 }), 200);
    assert.equal(r.ok, true); assert.ok(Array.isArray(r.scanRoots));
    const roots = new Set(r.scanRoots.map(normKey));
    assert.ok(!roots.has(normKey(F.root1)), 'root1 must be removed');
    assert.ok(roots.has(normKey(F.root2)) && roots.has(normKey(F.rootRepo)), 'other roots must remain');
    const v = await getCatalog(); assertCatalogView(v);
    assert.deepEqual(new Set(v.scanRoots.map(normKey)), roots, 'API catalog.scanRoots must match remove response');
    // preserved: proj-a recent, proj-b pinned
    const ea = entryByPath(v, F.projA); assert.ok(ea, 'recent proj-a must be preserved'); assert.equal(ea.pinned, false); assert.deepEqual(ea.sources, ['recent']);
    const eb = entryByPath(v, F.projB); assert.ok(eb, 'pinned proj-b must be preserved'); assert.equal(eb.pinned, true); assert.deepEqual(eb.sources, ['pinned']);
    // dropped: discovered-only repos under root1
    for (const gone of [F.d3, F.d4, F.d5, F.d6, F.wtMain, F.wtLinked, F.nestedRepo, F.bare]) {
      assert.equal(entryByPath(v, gone), undefined, 'discovered-only under root1 must be dropped: ' + gone);
    }
    expectErr(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.d3)), 400, 'REPO_NOT_OPEN');
    expectJson(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.projA)), 200);
    expectJson(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.projB)), 200);
    // root2 discovered stays
    const eo = entryByPath(v, F.otherRepo); assert.ok(eo, 'root2 discovered repo must remain'); assert.ok(eo.sources.includes('discovered'));
  });
  check('CAT-15', 'scan-roots/remove root2 + rootRepo: persisted scanRoots=[]; catalog view falls back to effectiveRoots; unknown root idempotent 200; invalid -> 400', async () => {
    expectJson(await call('POST', '/api/repos/scan-roots/remove', { root: F.root2 }), 200);
    assert.equal(entryByPath(await getCatalog(), F.otherRepo), undefined, 'other-repo should be dropped with root2');
    expectErr(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.otherRepo)), 400, 'REPO_NOT_OPEN');
    const r3 = expectJson(await call('POST', '/api/repos/scan-roots/remove', { root: F.rootRepo }), 200);
    assert.equal(r3.ok, true); assert.deepEqual(r3.scanRoots, [], 'all roots removed -> []');
    const v = await getCatalog(); assertCatalogView(v);
    // root1 may legitimately reappear as a derived parent of recent/pinned repos (proj-a/proj-b); root2/rootRepo may not.
    for (const removed of [F.root2, F.rootRepo]) {
      assert.ok(!v.scanRoots.map(normKey).includes(normKey(removed)), 'removed root must not appear in effective scanRoots: ' + removed);
    }
    assert.ok(v.scanRoots.length >= 1, 'persisted roots empty -> effectiveRoots derives recents/pins parents or homedir');
    for (const r of v.scanRoots) assert.ok(fs.existsSync(r), 'effective scanRoot must exist: ' + r);
    for (const gone of [F.rootRepo, F.rootRepoChild]) assert.equal(entryByPath(v, gone), undefined, 'rootRepo discovered must be dropped: ' + gone);
    const unk = expectJson(await call('POST', '/api/repos/scan-roots/remove', { root: path.join(G.tmpDir, 'catalog', 'unknown-root-xyz') }), 200);
    assert.equal(unk.ok, true); assert.deepEqual(unk.scanRoots, []);
    expectErr(await call('POST', '/api/repos/scan-roots/remove', {}), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/scan-roots/remove', { root: '' }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/repos/scan-roots/remove', { root: 123 }), 400, 'BAD_REQUEST');
    const cat = JSON.parse(fs.readFileSync(path.join(G.stateDir, 'catalog.json'), 'utf8'));
    assert.deepEqual(cat.scanRoots, [], 'persisted scanRoots must be empty');
  });

  // ===== SAVE / UNDO =====
  section('SAVE / UNDO-SAVE');
  check('SAVE-01', 'clean save (push:false) -> 200 {ok:true,created:false,commit:null}, no push field, status clean', async () => {
    await openRepo(F.repoA);
    const base = headOf(F.repoA); S.repoABase = base;
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoA }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, false); assert.equal(r.commit, null);
    assert.ok(!('push' in r), 'push field must be absent when push not requested: ' + JSON.stringify(r.push));
    assert.equal(r.status.clean, true);
    assert.equal(headOf(F.repoA), base);
  });
  check('SAVE-02', 'dirty save explicit message: created:true, M/A/D files, headBefore/branch/subject/undo, clean status, one new commit', async () => {
    writeFile(F.repoA, 'README.md', 'README modified\n');
    fs.rmSync(path.join(F.repoA, 'old.txt'));
    writeFile(F.repoA, 'untracked.txt', 'new file\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoA, message: 'feat: atomic save' }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, true); assert.ok(r.commit, 'commit missing');
    const c = r.commit;
    assert.match(c.sha, /^[0-9a-f]{40}$/);
    assert.equal(c.headBefore, S.repoABase); assert.equal(c.branch, 'main');
    assert.equal(c.subject, 'feat: atomic save'); assert.equal(c.message, 'feat: atomic save'); assert.equal(c.autoMessage, false);
    const files = Object.fromEntries(c.files.map((f) => [f.path.replace(/\\/g, '/'), f.status]));
    assert.equal(files['README.md'], 'M'); assert.equal(files['untracked.txt'], 'A'); assert.equal(files['old.txt'], 'D');
    assert.equal(c.undo.available, true);
    assert.equal(r.status.clean, true);
    assert.equal(headOf(F.repoA), c.sha);
    assert.equal(fixtureGit(F.repoA, ['log', '-1', '--format=%s']).stdout, 'feat: atomic save');
    assert.equal(porcelain(F.repoA), '');
    S.repoASha1 = c.sha;
  });
  check('SAVE-03', 'second save on clean tree -> created:false, commit:null, no extra commit', async () => {
    const before = headOf(F.repoA); const cnt = commitCount(F.repoA);
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoA, message: 'should not commit' }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, false); assert.equal(r.commit, null);
    assert.equal(headOf(F.repoA), before); assert.equal(commitCount(F.repoA), cnt); assert.equal(porcelain(F.repoA), '');
  });
  check('UNDO-01', 'undo-save success: HEAD back to headBefore, changes kept staged, worktree files untouched', async () => {
    const r = expectJson(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: S.repoASha1 }), 200);
    assert.equal(r.ok, true); assert.equal(r.undoneSha, S.repoASha1); assert.equal(r.head, S.repoABase);
    assert.equal(typeof r.subject, 'string'); assert.equal(r.status.clean, false);
    assert.equal(headOf(F.repoA), S.repoABase);
    assert.equal(fs.readFileSync(path.join(F.repoA, 'README.md'), 'utf8'), 'README modified\n');
    assert.ok(fs.existsSync(path.join(F.repoA, 'untracked.txt')), 'untracked file content must be preserved');
    assert.ok(!fs.existsSync(path.join(F.repoA, 'old.txt')), 'deleted file must stay deleted in worktree');
    const staged = stagedNames(F.repoA);
    for (const f of ['README.md', 'untracked.txt', 'old.txt']) assert.ok(staged.includes(f), 'expected staged ' + f + '; got ' + JSON.stringify(staged));
  });
  check('SAVE-04', 'save with blank/omitted message auto-generates 保存修改 · M月D日 HH:MM (autoMessage:true)', async () => {
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoA }), 200);
    assert.equal(r.created, true); assert.ok(r.commit);
    const c = r.commit;
    assert.equal(c.autoMessage, true);
    assert.match(c.subject, AUTO_MSG_RE, 'subject=' + JSON.stringify(c.subject));
    assert.equal(c.message, c.subject);
    assert.equal(c.headBefore, S.repoABase);
    assert.equal(c.undo.available, true);
    const files = Object.fromEntries(c.files.map((f) => [f.path.replace(/\\/g, '/'), f.status]));
    assert.equal(files['README.md'], 'M'); assert.equal(files['untracked.txt'], 'A'); assert.equal(files['old.txt'], 'D');
    assert.equal(r.status.clean, true); assert.equal(porcelain(F.repoA), '');
    S.repoASha2 = c.sha;
  });
  check('UNDO-02', 'undo-save missing/invalid sha or repo -> 400 BAD_REQUEST / REPO_NOT_OPEN', async () => {
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: '' }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: 123 }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/undo-save', { sha: 'a'.repeat(40) }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.plainDir, sha: 'a'.repeat(40) }), 400, 'REPO_NOT_OPEN');
  });
  check('UNDO-03', 'undo-save with sha that does not match last save marker -> 409 UNDO_NOT_SAVE, HEAD unchanged', async () => {
    const before = headOf(F.repoA);
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: '0'.repeat(40) }), 409, 'UNDO_NOT_SAVE');
    assert.equal(headOf(F.repoA), before);
  });
  check('UNDO-04', 'undo-save valid -> 200; repeating same sha after marker cleared -> 409 UNDO_NOT_SAVE', async () => {
    const r = expectJson(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: S.repoASha2 }), 200);
    assert.equal(r.ok, true); assert.equal(r.head, S.repoABase); assert.equal(r.undoneSha, S.repoASha2);
    assert.equal(headOf(F.repoA), S.repoABase);
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: S.repoASha2 }), 409, 'UNDO_NOT_SAVE');
    assert.equal(headOf(F.repoA), S.repoABase);
  });
  check('UNDO-05', 'undo-save guard HEAD_MOVED: external commit after save -> 409 HEAD_MOVED, HEAD untouched', async () => {
    const s = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoA, message: 'feat: base for head moved' }), 200);
    assert.equal(s.created, true); assert.equal(porcelain(F.repoA), '');
    const shaX = s.commit.sha;
    fixtureGit(F.repoA, ['commit', '--allow-empty', '--no-verify', '-m', 'external move']);
    const ext = headOf(F.repoA); assert.notEqual(ext, shaX);
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoA, sha: shaX }), 409, 'HEAD_MOVED');
    assert.equal(headOf(F.repoA), ext, 'HEAD_MOVED must not reset HEAD');
  });
  check('SAVE-05', 'includeUntracked:false commits only tracked change; untracked file remains', async () => {
    await openRepo(F.repoInc);
    writeFile(F.repoInc, 'tracked.txt', 'tracked modified\n');
    writeFile(F.repoInc, 'untracked-new.txt', 'new\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoInc, message: 'tracked only', includeUntracked: false }), 200);
    assert.equal(r.created, true);
    const files = r.commit.files.map((f) => f.path.replace(/\\/g, '/') + ':' + f.status);
    assert.deepEqual(files, ['tracked.txt:M'], 'only tracked.txt should be committed; got ' + JSON.stringify(files));
    assert.ok(!files.some((x) => x.startsWith('untracked-new.txt')), 'untracked file must not be committed');
    assert.ok(porcelain(F.repoInc).includes('untracked-new.txt'), 'untracked file must still exist as untracked');
    assert.equal(r.status.clean, false);
  });
  check('SAVE-06', 'default includeUntracked:true commits remaining untracked file; tree clean', async () => {
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoInc, message: 'add untracked' }), 200);
    assert.equal(r.created, true);
    const files = Object.fromEntries(r.commit.files.map((f) => [f.path.replace(/\\/g, '/'), f.status]));
    assert.equal(files['untracked-new.txt'], 'A');
    assert.equal(r.status.clean, true); assert.equal(porcelain(F.repoInc), '');
  });
  check('SAVE-07', 'message >20000 chars or containing NUL -> 400 BAD_REQUEST, no staging/commit', async () => {
    await openRepo(F.repoMsg);
    writeFile(F.repoMsg, 'README.md', 'dirty for validation\n');
    const head = headOf(F.repoMsg); const cnt = commitCount(F.repoMsg);
    expectErr(await call('POST', '/api/worktree/save', { repo: F.repoMsg, message: 'x'.repeat(20001) }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/save', { repo: F.repoMsg, message: 'bad' + String.fromCharCode(0) + 'message' }), 400, 'BAD_REQUEST');
    assert.equal(headOf(F.repoMsg), head); assert.equal(commitCount(F.repoMsg), cnt);
    assert.deepEqual(stagedNames(F.repoMsg), [], 'invalid message must fail before staging');
    assert.ok(porcelain(F.repoMsg).includes('README.md'));
  });
  check('SAVE-08', 'unknown remote name -> 400 BAD_REQUEST before any staging/commit', async () => {
    const head = headOf(F.repoMsg); const cnt = commitCount(F.repoMsg);
    expectErr(await call('POST', '/api/worktree/save', { repo: F.repoMsg, message: 'bad remote', push: true, remote: 'no-such-remote' }), 400, 'BAD_REQUEST');
    assert.equal(headOf(F.repoMsg), head); assert.equal(commitCount(F.repoMsg), cnt);
    assert.deepEqual(stagedNames(F.repoMsg), []);
  });
  check('SAVE-09', 'multi-line CRLF message normalized to LF; subject is first line; stored commit matches', async () => {
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoMsg, message: 'line one\r\n\r\nbody line\r\n' }), 200);
    assert.equal(r.created, true); assert.ok(r.commit);
    const c = r.commit;
    assert.equal(c.subject, 'line one');
    assert.ok(!c.message.includes('\r'), 'message must not contain CR: ' + JSON.stringify(c.message));
    assert.ok(c.message.includes('line one') && c.message.includes('body line'), 'message lost body: ' + JSON.stringify(c.message));
    const raw = fixtureGit(F.repoMsg, ['log', '-1', '--format=%B']).stdout;
    assert.ok(raw.includes('line one') && raw.includes('body line'));
    assert.equal(r.status.clean, true); assert.equal(porcelain(F.repoMsg), '');
  });
  check('SAVE-10', 'root commit save (unborn HEAD): headBefore:null, branch main, undo unavailable reason root, 1 commit created', async () => {
    await openRepo(F.repoRoot);
    writeFile(F.repoRoot, 'root.txt', 'root\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoRoot, message: 'root save' }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, true); assert.ok(r.commit);
    const c = r.commit;
    assert.equal(c.headBefore, null); assert.equal(c.branch, 'main');
    assert.equal(c.undo.available, false); assert.equal(c.undo.reason, 'root');
    assert.equal(commitCount(F.repoRoot), 1); assert.equal(headOf(F.repoRoot), c.sha);
    assert.equal(r.status.clean, true);
    S.rootSha = c.sha;
  });
  check('UNDO-06', 'undo-save on root save -> 409 UNDO_ROOT_COMMIT, HEAD unchanged', async () => {
    const before = headOf(F.repoRoot);
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoRoot, sha: S.rootSha }), 409, 'UNDO_ROOT_COMMIT');
    assert.equal(headOf(F.repoRoot), before);
  });
  check('SAVE-11', 'save unknown repo -> 400 REPO_NOT_OPEN; missing/non-string repo -> 400 BAD_REQUEST', async () => {
    expectErr(await call('POST', '/api/worktree/save', { repo: F.plainDir }), 400, 'REPO_NOT_OPEN');
    expectErr(await call('POST', '/api/worktree/save', {}), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/save', { repo: 123 }), 400, 'BAD_REQUEST');
    expectErr(await call('POST', '/api/worktree/save', { repo: '' }), 400, 'BAD_REQUEST');
  });

  // ===== HOOK / IDENTITY / CONFLICT =====
  section('SAVE FAILURE MODES / GUARDS');
  check('HOOK-01', 'pre-commit hook failure -> 422 GIT_FAILED step:commit staged:true reason:hook, index NOT rolled back, no commit', async () => {
    await openRepo(F.repoHook);
    writeHook(F.repoHook, 'pre-commit', 'echo "ACCEPT_HOOK_REJECT_MARKER" >&2\nexit 1\n');
    writeFile(F.repoHook, 'README.md', 'hook change\n');
    const head = headOf(F.repoHook); const cnt = commitCount(F.repoHook);
    const e = expectErr(await call('POST', '/api/worktree/save', { repo: F.repoHook, message: 'should fail in hook' }), 422, 'GIT_FAILED');
    assert.equal(e.step, 'commit'); assert.equal(e.staged, true); assert.equal(e.reason, 'hook');
    assert.equal(typeof e.detail, 'string'); assert.ok(e.detail.includes('ACCEPT_HOOK_REJECT_MARKER'), 'detail must include hook output: ' + String(e.detail).slice(0, 300));
    assert.equal(typeof e.command, 'string'); assert.ok(e.command.length > 0, 'command missing');
    assert.equal(headOf(F.repoHook), head, 'HEAD must not move on hook failure');
    assert.equal(commitCount(F.repoHook), cnt);
    const staged = stagedNames(F.repoHook);
    assert.ok(staged.includes('README.md'), 'staged changes must be kept (no index rollback); staged=' + JSON.stringify(staged));
    assert.equal(fs.readFileSync(path.join(F.repoHook, 'README.md'), 'utf8'), 'hook change\n');
  });
  check('HOOK-02', 'after removing failed hook, next save succeeds (lock released; retry works)', async () => {
    fs.rmSync(path.join(F.repoHook, '.git', 'hooks', 'pre-commit'), { force: true });
    const head = headOf(F.repoHook);
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoHook, message: 'retry after hook' }), 200);
    assert.equal(r.created, true); assert.ok(r.commit); assert.notEqual(r.commit.sha, head);
    assert.equal(headOf(F.repoHook), r.commit.sha); assert.equal(porcelain(F.repoHook), '');
    assert.deepEqual(stagedNames(F.repoHook), []);
  });
  check('HOOK-03', 'stage failure via .git/index.lock -> 422 GIT_FAILED step:stage staged:false, no commit; removing lock lets save succeed', async () => {
    const lock = path.join(F.repoHook, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    writeFile(F.repoHook, 'README.md', 'stage failure change\n');
    const head = headOf(F.repoHook); const cnt = commitCount(F.repoHook);
    let e;
    try {
      e = expectErr(await call('POST', '/api/worktree/save', { repo: F.repoHook, message: 'stage should fail' }), 422, 'GIT_FAILED');
    } finally {
      fs.rmSync(lock, { force: true });
    }
    assert.equal(e.step, 'stage'); assert.equal(e.staged, false);
    assert.equal(headOf(F.repoHook), head); assert.equal(commitCount(F.repoHook), cnt);
    assert.deepEqual(stagedNames(F.repoHook), [], 'nothing should be staged when git add fails');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoHook, message: 'recover after stage failure' }), 200);
    assert.equal(r.created, true); assert.equal(headOf(F.repoHook), r.commit.sha); assert.equal(porcelain(F.repoHook), '');
  });
  check('IDENT-01', 'missing git identity -> 422 IDENTITY_MISSING before staging; no staged change, no commit', async () => {
    await openRepo(F.repoIdentity);
    const pre = gitClean(F.repoIdentity, ['var', 'GIT_AUTHOR_IDENT']);
    assert.notEqual(pre.code, 0, 'fixture precondition failed: git identity is still resolvable in clean env: ' + pre.stdout);
    writeFile(F.repoIdentity, 'README.md', 'identity change\n');
    const head = headOf(F.repoIdentity); const cnt = commitCount(F.repoIdentity);
    const e = expectErr(await call('POST', '/api/worktree/save', { repo: F.repoIdentity, message: 'needs identity' }), 422, 'IDENTITY_MISSING');
    assert.equal(typeof e.detail, 'string'); assert.ok(e.detail.length > 0, 'detail with git identity error line expected');
    assert.equal(headOf(F.repoIdentity), head, 'no commit may be created');
    assert.equal(commitCount(F.repoIdentity), cnt);
    assert.deepEqual(stagedNames(F.repoIdentity), [], 'identity preflight must run BEFORE staging');
    assert.equal(fs.readFileSync(path.join(F.repoIdentity, 'README.md'), 'utf8'), 'identity change\n');
  });
  check('IDENT-02', 'after setting repo-local identity, save succeeds', async () => {
    fixtureGit(F.repoIdentity, ['config', 'user.name', 'Identity Now']);
    fixtureGit(F.repoIdentity, ['config', 'user.email', 'identity@example.invalid']);
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoIdentity, message: 'after identity set' }), 200);
    assert.equal(r.created, true); assert.equal(headOf(F.repoIdentity), r.commit.sha); assert.equal(porcelain(F.repoIdentity), '');
  });
  check('CONFLICT-01', 'merge in progress -> 409 OPERATION_IN_PROGRESS (before conflicted check), HEAD unchanged', async () => {
    await openRepo(F.repoConflict);
    fixtureGit(F.repoConflict, ['checkout', '-b', 'side']);
    writeFile(F.repoConflict, 'shared.txt', 'side change\n');
    fixtureGit(F.repoConflict, ['add', '-A']); fixtureGit(F.repoConflict, ['commit', '--no-verify', '-m', 'side']);
    fixtureGit(F.repoConflict, ['checkout', 'main']);
    writeFile(F.repoConflict, 'shared.txt', 'main change\n');
    fixtureGit(F.repoConflict, ['add', '-A']); fixtureGit(F.repoConflict, ['commit', '--no-verify', '-m', 'main']);
    const m = fixtureGit(F.repoConflict, ['merge', 'side'], { allowFail: true });
    assert.notEqual(m.code, 0, 'merge should conflict for fixture');
    assert.ok(fs.existsSync(path.join(F.repoConflict, '.git', 'MERGE_HEAD')), 'MERGE_HEAD missing');
    const head = headOf(F.repoConflict); const cnt = commitCount(F.repoConflict);
    const e = expectErr(await call('POST', '/api/worktree/save', { repo: F.repoConflict, message: 'blocked by merge' }), 409, 'OPERATION_IN_PROGRESS');
    assert.equal(headOf(F.repoConflict), head); assert.equal(commitCount(F.repoConflict), cnt);
    if (e.operation !== undefined) assert.equal(typeof e.operation, 'string');
  });
  check('CONFLICT-02', 'conflicted index without MERGE_HEAD -> 409 REPO_CONFLICTED, HEAD unchanged', async () => {
    fs.rmSync(path.join(F.repoConflict, '.git', 'MERGE_HEAD'), { force: true });
    const st = expectJson(await call('GET', '/api/worktree/status?repo=' + encodeURIComponent(F.repoConflict)), 200);
    assert.equal(st.repo.operation, null, 'operation must be null without MERGE_HEAD; got ' + JSON.stringify(st.repo.operation));
    assert.ok(st.counts.conflicted > 0, 'conflicted count expected > 0; got ' + st.counts.conflicted);
    const head = headOf(F.repoConflict); const cnt = commitCount(F.repoConflict);
    expectErr(await call('POST', '/api/worktree/save', { repo: F.repoConflict, message: 'blocked by conflicts' }), 409, 'REPO_CONFLICTED');
    assert.equal(headOf(F.repoConflict), head); assert.equal(commitCount(F.repoConflict), cnt);
  });

  // ===== PUSH =====
  section('SAVE + PUSH');
  check('PUSH-01', 'save push:true success: commit pushed, upstream set, push.ok:true, undo.available:false reason:pushed', async () => {
    await openRepo(F.repoPush);
    S.pushBase = headOf(F.repoPush);
    writeFile(F.repoPush, 'README.md', 'pushed change\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoPush, message: 'feat: push success', push: true }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, true); assert.ok(r.commit);
    assert.ok(r.push, 'push result missing');
    assert.equal(r.push.attempted, true); assert.equal(r.push.ok, true);
    if (r.push.remote !== undefined) assert.equal(r.push.remote, 'origin');
    if (r.push.branch !== undefined) assert.equal(r.push.branch, 'main');
    const c = r.commit;
    assert.equal(c.undo.available, false); assert.equal(c.undo.reason, 'pushed');
    assert.equal(r.status.clean, true);
    assert.equal(headOf(F.repoPush), c.sha);
    assert.equal(fixtureGit(F.remotePush, ['rev-parse', 'refs/heads/main']).stdout, c.sha, 'remote main should receive the new commit');
    const up = fixtureGit(F.repoPush, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).stdout;
    assert.equal(up, 'origin/main', 'upstream should be set to origin/main');
    assert.equal(porcelain(F.repoPush), '');
    S.pushSha = c.sha;
  });
  check('PUSH-02', 'undo-save on pushed commit: 409 UNDO_PUSHED without allowPushed; allowPushed:true succeeds locally, remote keeps commit', async () => {
    expectErr(await call('POST', '/api/worktree/undo-save', { repo: F.repoPush, sha: S.pushSha }), 409, 'UNDO_PUSHED');
    assert.equal(headOf(F.repoPush), S.pushSha);
    const r = expectJson(await call('POST', '/api/worktree/undo-save', { repo: F.repoPush, sha: S.pushSha, allowPushed: true }), 200);
    assert.equal(r.ok, true); assert.equal(r.undoSha || r.undoneSha, S.pushSha); assert.equal(r.head, S.pushBase);
    assert.equal(headOf(F.repoPush), S.pushBase);
    assert.equal(fixtureGit(F.remotePush, ['rev-parse', 'refs/heads/main']).stdout, S.pushSha, 'remote branch must not be rewritten');
    assert.ok(stagedNames(F.repoPush).includes('README.md'), 'changes should be staged after soft reset');
  });
  check('PUSH-03', 'clean tree + push:true pushes existing unpushed commits: created:false, commit:null, push.ok:true, HEAD unchanged', async () => {
    await openRepo(F.repoPush2);
    const head = headOf(F.repoPush2);
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoPush2, push: true }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, false); assert.equal(r.commit, null);
    assert.ok(r.push, 'push result missing'); assert.equal(r.push.attempted, true); assert.equal(r.push.ok, true);
    assert.equal(r.status.clean, true);
    assert.equal(headOf(F.repoPush2), head, 'no new commit should be created');
    assert.equal(fixtureGit(F.remotePush2, ['rev-parse', 'refs/heads/main']).stdout, head, 'remote should receive existing unpushed commit');
    assert.equal(fixtureGit(F.repoPush2, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).stdout, 'origin/main');
  });
  check('PUSH-04', 'commit ok + push rejected (stale remote / non-fast-forward) -> HTTP 200 ok:true created:true push.ok:false, commit kept, no rollback/pull', async () => {
    await openRepo(F.repoFail);
    const before = headOf(F.repoFail);
    writeFile(F.repoFail, 'README.md', 'local survives push reject\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoFail, message: 'feat: local survives push reject', push: true }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, true); assert.ok(r.commit);
    assert.ok(r.push, 'push result missing'); assert.equal(r.push.attempted, true); assert.equal(r.push.ok, false);
    assert.equal(r.push.code, 'PUSH_REJECTED', 'expected PUSH_REJECTED for non-fast-forward; push=' + JSON.stringify(r.push).slice(0, 500));
    assert.ok(!r.push.skipped, 'must not skip BEHIND when remote-tracking ref is stale; push=' + JSON.stringify(r.push).slice(0, 300));
    assert.equal(r.commit.undo.available, true, 'unpushed commit should stay undoable');
    const c = r.commit;
    assert.notEqual(c.sha, before);
    assert.equal(headOf(F.repoFail), c.sha, 'local commit must be retained');
    assert.equal(commitCount(F.repoFail), commitCount(F.otherClone));
    assert.notEqual(fixtureGit(F.remoteFail, ['rev-parse', 'refs/heads/main']).stdout, c.sha, 'remote must not have rejected commit');
    assert.equal(fixtureGit(F.remoteFail, ['rev-parse', 'refs/heads/main']).stdout, F.otherHead, 'remote must stay at other clone commit');
    assert.equal(porcelain(F.repoFail), '', 'worktree must be clean; no auto-pull/merge happened');
    assert.ok(!fs.existsSync(path.join(F.repoFail, '.git', 'MERGE_HEAD')), 'no merge in progress');
    assert.ok(!fs.existsSync(path.join(F.repoFail, '.git', 'rebase-merge')), 'no rebase in progress');
    assert.equal(r.status.clean, true);
    const outText = [r.push.detail, r.push.output, r.push.message].filter((x) => typeof x === 'string').join('\n');
    assert.ok(outText.length > 0, 'push failure should expose detail/output/message');
    S.failSha = c.sha;
  });
  check('PUSH-05', 'retry push on clean tree after failure: created:false commit:null, push attempted ok:false, no duplicate commit', async () => {
    const head = headOf(F.repoFail); const cnt = commitCount(F.repoFail);
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoFail, push: true }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, false); assert.equal(r.commit, null);
    assert.ok(r.push); assert.equal(r.push.attempted, true); assert.equal(r.push.ok, false);
    assert.equal(headOf(F.repoFail), head); assert.equal(commitCount(F.repoFail), cnt);
    assert.equal(porcelain(F.repoFail), '');
  });
  check('PUSH-06', 'save with push:true and no remote -> push skipped NO_REMOTE, commit retained', async () => {
    await openRepo(F.repoNoRemote);
    writeFile(F.repoNoRemote, 'README.md', 'no remote change\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoNoRemote, message: 'no remote save', push: true }), 200);
    assert.equal(r.created, true); assert.ok(r.commit); assert.ok(r.push);
    assert.equal(r.push.attempted, false); assert.equal(r.push.ok, false); assert.equal(r.push.skipped, 'NO_REMOTE');
    assert.equal(headOf(F.repoNoRemote), r.commit.sha); assert.equal(r.status.clean, true);
  });
  check('PUSH-07', 'detached HEAD save: branch:null, undo unavailable reason detached; push:true skipped DETACHED_HEAD', async () => {
    await openRepo(F.repoDetached);
    fixtureGit(F.repoDetached, ['checkout', '--detach']);
    writeFile(F.repoDetached, 'README.md', 'detached change\n');
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoDetached, message: 'detached save' }), 200);
    assert.equal(r.created, true); assert.ok(r.commit);
    assert.equal(r.commit.branch, null); assert.equal(r.commit.undo.available, false); assert.equal(r.commit.undo.reason, 'detached');
    assert.equal(headOf(F.repoDetached), r.commit.sha);
    writeFile(F.repoDetached, 'README.md', 'detached push change\n');
    const r2 = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoDetached, message: 'detached push', push: true }), 200);
    assert.equal(r2.created, true); assert.ok(r2.commit); assert.equal(r2.commit.branch, null);
    assert.ok(r2.push); assert.equal(r2.push.attempted, false); assert.equal(r2.push.ok, false); assert.equal(r2.push.skipped, 'DETACHED_HEAD');
    assert.equal(headOf(F.repoDetached), r2.commit.sha);
  });

  // ===== CONCURRENCY / LOCK =====
  section('CONCURRENCY / LOCK');
  check('CONC-01', 'two concurrent saves on same repo: exactly one created:true, other created:false (queued), one commit', async () => {
    await openRepo(F.repoConcurrent);
    writeFile(F.repoConcurrent, 'README.md', 'concurrent change\n');
    const beforeCnt = commitCount(F.repoConcurrent);
    const [a, b] = await Promise.all([
      call('POST', '/api/worktree/save', { repo: F.repoConcurrent, message: 'concurrent save A' }),
      call('POST', '/api/worktree/save', { repo: F.repoConcurrent, message: 'concurrent save B' }),
    ]);
    const ja = expectJson(a, 200); const jb = expectJson(b, 200);
    assert.equal(ja.ok, true); assert.equal(jb.ok, true);
    const created = [ja.created, jb.created];
    assert.equal(created.filter(Boolean).length, 1, 'exactly one save should create a commit; got ' + JSON.stringify(created) + ' bodies=' + a.text.slice(0, 200) + ' / ' + b.text.slice(0, 200));
    const loser = ja.created ? jb : ja;
    assert.equal(loser.commit, null);
    const winner = ja.created ? ja : jb;
    assert.equal(headOf(F.repoConcurrent), winner.commit.sha);
    assert.equal(commitCount(F.repoConcurrent), beforeCnt + 1);
    assert.equal(porcelain(F.repoConcurrent), '');
  });
  check('LOCK-01', 'slow pre-commit holds repo lock; second save times out with 409 REPO_BUSY; first still succeeds with one commit', async () => {
    await openRepo(F.repoSlow);
    writeHook(F.repoSlow, 'pre-commit', 'sleep 12\nexit 0\n');
    writeFile(F.repoSlow, 'README.md', 'slow hook change\n');
    const head = headOf(F.repoSlow); const cnt = commitCount(F.repoSlow);
    const p1 = call('POST', '/api/worktree/save', { repo: F.repoSlow, message: 'slow save' });
    await sleep(450);
    const p2 = await call('POST', '/api/worktree/save', { repo: F.repoSlow, message: 'contender save' });
    expectErr(p2, 409, 'REPO_BUSY');
    const r1 = expectJson(await p1, 200);
    assert.equal(r1.created, true); assert.ok(r1.commit);
    assert.notEqual(r1.commit.sha, head);
    assert.equal(headOf(F.repoSlow), r1.commit.sha);
    assert.equal(commitCount(F.repoSlow), cnt + 1, 'only the slow save may create a commit');
    assert.equal(porcelain(F.repoSlow), '');
  });
  check('LOCK-02', 'lock released after slow save; follow-up clean save gets 200 created:false (not fake REPO_BUSY)', async () => {
    const r = expectJson(await call('POST', '/api/worktree/save', { repo: F.repoSlow }), 200);
    assert.equal(r.ok, true); assert.equal(r.created, false); assert.equal(r.commit, null);
  });
}

// ---------- runner ----------
async function main() {
  G.tmpDir = fs.mkdtempSync(path.join(TMP_BASE, 'git-atlas-accept-'));
  G.stateDir = path.join(G.tmpDir, 'state');
  G.isoHome = path.join(G.tmpDir, 'home');
  G.emptyGitconfig = path.join(G.tmpDir, 'empty.gitconfig');
  G.traceFile = path.join(G.tmpDir, 'git-trace2.log');
  mkDir(G.stateDir); mkDir(G.isoHome);
  fs.writeFileSync(G.emptyGitconfig, '');
  if (normKey(G.stateDir).startsWith(normKey(REAL_STATE) + path.sep) || normKey(G.stateDir) === normKey(REAL_STATE)) {
    throw new Error('refusing to run with state dir inside real ~/.git-atlas: ' + G.stateDir);
  }
  G.fixtureEnv = fixtureEnv();
  const realBefore = realStateFingerprint();
  console.log('tmpDir:   ' + G.tmpDir);
  console.log('stateDir: ' + G.stateDir);
  console.log('repoRoot: ' + REPO_ROOT);

  let failed = 0; let passed = 0; let skipped = 0;
  const failures = [];
  try {
    const tFix = Date.now();
    await buildFixtures();
    console.log('fixtures built in ' + (Date.now() - tFix) + 'ms');
    await startServer();
    console.log('server ready at ' + G.baseUrl + ' (PORT=' + G.port + ', GIT_ATLAS_HOME=' + G.stateDir + ')');
    registerChecks();
    S.traceOffset = traceSize();
    let printedSection = '';
    for (const c of checks) {
      if (ONLY.length && !ONLY.some((p) => c.id.startsWith(p))) continue;
      if (c.section !== printedSection) { printedSection = c.section; console.log(''); console.log('== ' + c.section + ' =='); }
      try {
        await c.fn();
        checkServerAlive();
        passed++;
        console.log('PASS  ' + c.id + '  ' + c.desc);
      } catch (e) {
        if (e instanceof Skip) {
          skipped++;
          console.log('SKIP  ' + c.id + '  ' + c.desc + ' -- ' + e.message);
          continue;
        }
        failed++;
        const msg = e && e.message ? e.message : String(e);
        failures.push({ id: c.id, desc: c.desc, msg });
        console.log('FAIL  ' + c.id + '  ' + c.desc);
        console.log('      ' + msg.replace(/\r?\n/g, '\n      ').slice(0, 2200));
      }
    }
  } catch (e) {
    failed++;
    failures.push({ id: 'SETUP', desc: 'suite setup', msg: e && e.message ? e.message : String(e) });
    console.log('FAIL  SETUP  ' + (e && e.stack ? e.stack : e));
  } finally {
    if (G.serverLogs.length && failed > 0) {
      console.log('');
      console.log('--- server log tail (last 4000 chars) ---');
      console.log(G.serverLogs.join('').slice(-4000));
    }
    await stopServer();
    const realAfter = realStateFingerprint();
    const unchanged = JSON.stringify(realBefore) === JSON.stringify(realAfter);
    console.log('');
    console.log(unchanged ? 'SAFE  real ~/.git-atlas unchanged during run' : 'WARN  real ~/.git-atlas fingerprint changed during run (possibly external activity)');
    if (unchanged) console.log('REAL-STATE-OK ' + JSON.stringify(realBefore));
    if (KEEP) {
      console.log('KEEP  temp dir left at ' + G.tmpDir);
    } else {
      try { fs.rmSync(G.tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch (e) { console.log('WARN  temp cleanup failed: ' + e.message + ' (' + G.tmpDir + ')'); }
    }
  }
  console.log('');
  console.log('=== SUMMARY ===');
  console.log('PASS ' + passed + '  FAIL ' + failed + '  SKIP ' + skipped + '  TOTAL ' + (passed + failed + skipped));
  if (failures.length) {
    console.log('FAILURES:');
    for (const f of failures) console.log('- ' + f.id + ': ' + f.desc + ' :: ' + f.msg.split(/\r?\n/)[0].slice(0, 300));
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((e) => {
  console.error('FATAL ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
