#!/usr/bin/env node
// API 基准：对 bench-big 跑一组固定请求，记录延迟/载荷与实际启动的 git 进程数。
// 为避免测量工具本身影响延迟：延迟/载荷在无注入的服务上测量；git 进程数在另一个设置了
// GIT_TRACE2_EVENT 的服务上按请求窗口内 "event":"start" 行数统计（不改产品代码）。
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ensureFixtures, REPO_ROOT } from './fixtures.mjs';
import { forgetRecent, getFreePort, median, parseArgs, round, sleep, startBenchServer } from './lib.mjs';

const args = parseArgs();
const runs = Number(args.runs || 5);
const tag = String(args.tag || 'baseline');
const outFile = path.resolve(REPO_ROOT, String(args.out || 'docs/bench/api-baseline.json'));
const fix = ensureFixtures({ dir: args.dir, force: Boolean(args.force) });

function traceDelta(traceFile, fromByte) {
  let buf = Buffer.alloc(0);
  try { buf = fs.readFileSync(traceFile); } catch { return { next: fromByte, starts: 0 }; }
  const next = buf.length;
  if (fromByte >= next) return { next, starts: 0 };
  const text = buf.subarray(fromByte).toString('utf8');
  return { next, starts: (text.match(/"event":"start"/g) || []).length };
}
function traceSize(traceFile) {
  try { return fs.statSync(traceFile).size; } catch { return 0; }
}

async function openRepo(base, repoPath) {
  const r = await fetch(base + '/api/repos/open', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: repoPath }),
  });
  if (!r.ok) throw new Error('打开基准仓库失败: ' + (await r.text()));
}

// 用并发批次制造 journal 记录：/api/history/log 每次新增 1 条非 silent 记录，并发 20 路直到 ≥320 条。
async function warmJournal(base, q) {
  for (let wave = 0; wave < 30; wave++) {
    await Promise.all(Array.from({ length: 20 }, async () => {
      const r = await fetch(base + '/api/history/log?' + q({ limit: '1' }), { signal: AbortSignal.timeout(60000) });
      await r.arrayBuffer();
    }));
    const pre = await (await fetch(base + '/api/journal?' + q({ limit: '400' }), { signal: AbortSignal.timeout(60000) })).json();
    if ((pre.entries?.length ?? 0) >= 320) return pre;
  }
  return null;
}

function collectMeta(id, buf) {
  try {
    const text = buf.toString('utf8');
    if (id === 'commitHead' || id === 'commitHeadPatch') { const j = JSON.parse(text); return { files: j.files?.length ?? 0, hasDiffField: typeof j.diff === 'string' && j.diff.length > 0 }; }
    if (id === 'snapshot' || id === 'snapshotFresh' || id === 'snapshotCold') { const j = JSON.parse(text); return { files: j.files?.length ?? 0, hasRepo: !!j.repo, revision: j.revision ? 'yes' : 'no' }; }
    if (id === 'fileDiff') { const j = JSON.parse(text); return { diffLines: (j.unified || '').split('\n').length }; }
    if (id === 'blame') { const j = JSON.parse(text); return { lines: j.lines?.length ?? 0 }; }
    if (id === 'journal300') { const j = JSON.parse(text); return { entries: j.entries?.length ?? 0 }; }
    if (id === 'log50' || id === 'logSkip1000') { const j = JSON.parse(text); return { commits: j.commits?.length ?? 0 }; }
  } catch { /* meta 可选 */ }
  return {};
}

function makeEndpoints(base, repo, head) {
  const q = (params) => new URLSearchParams({ repo, ...params }).toString();
  return [
    { id: 'repoInfo', label: 'GET /api/repo/info', path: '/api/repo/info?' + q({}) },
    { id: 'worktreeStatus', label: 'GET /api/worktree/status', path: '/api/worktree/status?' + q({}) },
    { id: 'snapshot', label: 'GET /api/repo/snapshot (TTL 缓存命中)', path: '/api/repo/snapshot?' + q({}) },
    { id: 'snapshotFresh', label: 'GET /api/repo/snapshot?fresh=1 (只重跑 status)', path: '/api/repo/snapshot?' + q({ fresh: '1' }) },
    { id: 'snapshotCold', label: 'GET /api/repo/snapshot?fresh=1 (TTL 过期冷状态)', path: '/api/repo/snapshot?' + q({ fresh: '1' }), before: () => sleep(480) },
    { id: 'log50', label: 'GET /api/history/log (limit=50)', path: '/api/history/log?' + q({ limit: '50' }) },
    { id: 'logSkip1000', label: 'GET /api/history/log (limit=50, skip=1000)', path: '/api/history/log?' + q({ limit: '50', skip: '1000' }) },
    { id: 'branches', label: 'GET /api/branches/list', path: '/api/branches/list?' + q({}) },
    { id: 'tags', label: 'GET /api/tags/list', path: '/api/tags/list?' + q({}) },
    { id: 'stashes', label: 'GET /api/stash/list', path: '/api/stash/list?' + q({}) },
    { id: 'remotes', label: 'GET /api/remotes/list', path: '/api/remotes/list?' + q({}) },
    { id: 'commitHead', label: 'GET /api/history/commit (HEAD, 无 patch)', path: '/api/history/commit?' + q({ sha: head }) },
    { id: 'commitHeadPatch', label: 'GET /api/history/commit?patch=1 (HEAD, 带 patch)', path: '/api/history/commit?' + q({ sha: head, patch: '1' }) },
    { id: 'fileDiff', label: 'GET /api/history/file-diff (HEAD:app.ts, ~10k lines)', path: '/api/history/file-diff?' + q({ sha: head, path: 'app.ts' }) },
    { id: 'blame', label: 'GET /api/history/blame (HEAD:app.ts, 5000 lines)', path: '/api/history/blame?' + q({ path: 'app.ts', rev: head }) },
    { id: 'journal300', label: 'GET /api/journal (limit=300)', path: '/api/journal?' + q({ limit: '300' }) },
  ];
}

async function main() {
  // ---------- 第一遍：无 trace 注入，测延迟与载荷 ----------
  const logA = path.join(fix.dir, 'server-api-latency.log');
  const ttlEnv = { GIT_ATLAS_META_TTL_MS: '400', GIT_ATLAS_SNAPSHOT_TTL_MS: '400' };
  const srvA = await startBenchServer({ root: REPO_ROOT, port: args.port ? Number(args.port) : await getFreePort(), env: ttlEnv, logFile: logA });
  let head;
  const latencyBy = new Map();
  try {
    const base = srvA.baseUrl;
    await openRepo(base, fix.big);
    const q = (params) => new URLSearchParams({ repo: fix.big, ...params }).toString();
    const logRes = await (await fetch(base + '/api/history/log?' + q({ limit: '1' }))).json();
    head = logRes.commits[0].sha;
    const endpoints = makeEndpoints(base, fix.big, head);

    const warmed = await warmJournal(base, q);
    const pre = warmed || (await (await fetch(base + '/api/journal?' + q({ limit: '400' }))).json());
    console.log('[api] journal 预热后记录数=' + pre.entries.length + '（目标 ≥300）');

    for (const ep of endpoints) {
      const warm = await fetch(base + ep.path, { signal: AbortSignal.timeout(60000) });
      await warm.arrayBuffer();
      if (!warm.ok) throw new Error(ep.id + ' 预热失败: HTTP ' + warm.status);
      const samples = [];
      let lastBuf = Buffer.alloc(0);
      for (let i = 0; i < runs; i++) {
        if (ep.before) await ep.before();
        const t0 = performance.now();
        const res = await fetch(base + ep.path, { signal: AbortSignal.timeout(60000) });
        const buf = Buffer.from(await res.arrayBuffer());
        const ms = performance.now() - t0;
        if (!res.ok) throw new Error(ep.id + ' 失败: HTTP ' + res.status + ' ' + buf.subarray(0, 300).toString());
        lastBuf = buf;
        samples.push({ ms: round(ms, 2), bytes: buf.length, gzipBytes: gzipSync(buf).length, encoding: res.headers.get('content-encoding') || null });
      }
      latencyBy.set(ep.id, { samples, meta: collectMeta(ep.id, lastBuf) });
    }
  } finally {
    await srvA.stop();
  }

  // ---------- 第二遍：GIT_TRACE2_EVENT，仅统计 git 进程数 ----------
  const traceFile = fix.trace;
  fs.rmSync(traceFile, { force: true });
  const logB = path.join(fix.dir, 'server-api-trace.log');
  const srvB = await startBenchServer({
    root: REPO_ROOT,
    port: await getFreePort(),
    env: { ...ttlEnv, GIT_TRACE2_EVENT: traceFile.replace(/\\/g, '/') },
    logFile: logB,
  });
  const processesBy = new Map();
  try {
    const base = srvB.baseUrl;
    await openRepo(base, fix.big);
    const endpoints = makeEndpoints(base, fix.big, head);
    for (const ep of endpoints) {
      const warm = await fetch(base + ep.path, { signal: AbortSignal.timeout(60000) });
      await warm.arrayBuffer();
      await sleep(20);
      if (ep.before) await ep.before();
      const before = traceSize(traceFile);
      const res = await fetch(base + ep.path, { signal: AbortSignal.timeout(60000) });
      await res.arrayBuffer();
      if (!res.ok) throw new Error(ep.id + ' trace 请求失败: HTTP ' + res.status);
      await sleep(30);
      const { starts } = traceDelta(traceFile, before);
      processesBy.set(ep.id, starts);
    }
  } finally {
    await srvB.stop();
  }

  const q = (params) => new URLSearchParams({ repo: fix.big, ...params }).toString();
  const endpoints = makeEndpoints('', fix.big, head);
  const results = [];
  for (const ep of endpoints) {
    const lat = latencyBy.get(ep.id);
    const samples = lat.samples;
    const r = {
      id: ep.id,
      label: ep.label,
      medianMs: round(median(samples.map((s) => s.ms))),
      minMs: round(Math.min(...samples.map((s) => s.ms))),
      maxMs: round(Math.max(...samples.map((s) => s.ms))),
      bytes: Math.round(median(samples.map((s) => s.bytes))),
      gzipBytes: Math.round(median(samples.map((s) => s.gzipBytes))),
      encoding: samples[0].encoding,
      gitProcesses: processesBy.get(ep.id) ?? 0,
      meta: lat.meta,
      samples,
    };
    results.push(r);
    console.log('[api] ' + ep.id.padEnd(16) + ' median=' + String(r.medianMs).padStart(7) + 'ms  bytes=' + String(r.bytes).padStart(8) + '  gzip=' + String(r.gzipBytes).padStart(7) + '  git=' + String(r.gitProcesses).padStart(2) + (Object.keys(r.meta).length ? '  ' + JSON.stringify(r.meta) : ''));
  }

  const out = {
    tag,
    kind: 'api',
    generatedAt: new Date().toISOString(),
    env: { node: process.version, platform: process.platform, arch: process.arch, cwd: REPO_ROOT },
    fixture: { path: fix.big, commits: 1250, packages: 80, appLines: 5000, head },
    runs,
    notes: [
      '延迟与载荷在无 trace 注入的独立测试服务上测量，为本机回环、热缓存下 N 次请求的中位数，含 HTTP 传输与响应读取时间。',
      'gitProcesses 在另一个设置了 GIT_TRACE2_EVENT 的测试服务上测量，按请求窗口内 trace 文件新增的 "event":"start" 行数统计（每次 1 个样本，journal300 无需预热）。',
      'journal300 测量前先并发调用 /api/history/log（每次 1 条非 silent 记录）直到内存 journal ≥320 条。',
      'bytes 为 fetch 解压后的正文长度；gzipBytes 为对正文 gzip 压缩后的长度（>1024B 的 JSON 响应实际以 gzip 传输，encoding 字段记录响应头）。',
      '测试服务以 GIT_ATLAS_META_TTL_MS=400、GIT_ATLAS_SNAPSHOT_TTL_MS=400 启动；snapshotCold 在请求前等待 480ms 让元数据与快照缓存同时过期，以测量冷状态成本。',
      '所有测量使用专用端口，避免污染 3210 上日常服务的 journal 与最近仓库列表。',
    ],
    results,
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
  console.log('[api] 已写入 ' + outFile);
  await forgetRecent(fix.big);
  await forgetRecent(fix.ui);
}

main().catch((e) => { console.error('[api] 基准失败: ' + (e?.stack || e)); process.exit(1); });
