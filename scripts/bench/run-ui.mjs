#!/usr/bin/env node
// UI 基准：无头 Edge + CDP 驱动真实前端，测量启动首屏、点开大提交（10k 行 diff）、行级追溯（5k 行 blame）
// 与顶栏“刷新”的时间、网络请求、DOM 节点数与长任务；另起一个 GIT_TRACE2_EVENT 服务统计启动/刷新的 git 进程数。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureFixtures, REPO_ROOT } from './fixtures.mjs';
import { forgetRecent, getFreePort, median, parseArgs, round, sleep, startBenchServer, waitFor } from './lib.mjs';

const args = parseArgs();
const runs = Math.max(1, Number(args.runs || 3));
const tag = String(args.tag || 'baseline');
const outFile = path.resolve(REPO_ROOT, String(args.out || '.out/bench/ui-baseline.json'));
const fix = ensureFixtures({ dir: args.dir, force: Boolean(args.force) });
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PROFILE_A = path.join(fix.dir, 'edge-profile-ui-a');
const PROFILE_B = path.join(fix.dir, 'edge-profile-ui-b');
const VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };

const INIT_SCRIPT = [
  'window.__bench = { longTasks: [], firstHistAt: 0 };',
  'try {',
  "  new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__bench.longTasks.push({ start: Math.round(e.startTime * 10) / 10, dur: Math.round(e.duration * 10) / 10 }); }).observe({ type: 'longtask', buffered: true });",
  '} catch (e) {}',
  '(function waitHist() {',
  "  if (document.querySelector('.hist-row')) { window.__bench.firstHistAt = Math.round(performance.now() * 10) / 10; return; }",
  '  requestAnimationFrame(waitHist);',
  '})();',
].join('\n');

class NetworkTracker {
  constructor(baseUrl) {
    this.base = baseUrl;
    this.entries = new Map();
    this.all = [];
    this.inflight = new Set();
  }
  reset() {
    this.entries.clear();
    this.all = [];
    this.inflight.clear();
  }
  attach(cdp) {
    cdp.on('Network.requestWillBeSent', (p) => {
      const e = { id: p.requestId, url: p.request.url, method: p.request.method, type: p.type, ts: p.timestamp, status: null, bytes: null, ms: null, doneTs: null, failed: null };
      this.entries.set(p.requestId, e);
      this.all.push(e);
      if (e.url.startsWith(this.base)) this.inflight.add(p.requestId);
    });
    cdp.on('Network.responseReceived', (p) => {
      const e = this.entries.get(p.requestId);
      if (e) { e.status = p.response.status; e.mime = p.response.mimeType; }
    });
    cdp.on('Network.loadingFinished', (p) => {
      const e = this.entries.get(p.requestId);
      if (e) { e.finished = p.timestamp; e.bytes = p.encodedDataLength; e.ms = round((p.timestamp - e.ts) * 1000, 1); e.doneTs = p.timestamp; }
      this.inflight.delete(p.requestId);
    });
    cdp.on('Network.loadingFailed', (p) => {
      const e = this.entries.get(p.requestId);
      if (e) { e.failed = p.errorText || 'failed'; e.ms = round((p.timestamp - e.ts) * 1000, 1); }
      this.inflight.delete(p.requestId);
    });
  }
  async waitIdle({ idleMs = 400, timeoutMs = 15000 } = {}) {
    const t0 = Date.now();
    let quietSince = null;
    while (Date.now() - t0 < timeoutMs) {
      if (this.inflight.size === 0) {
        if (quietSince === null) quietSince = Date.now();
        if (Date.now() - quietSince >= idleMs) return true;
      } else quietSince = null;
      await sleep(20);
    }
    return false;
  }
}

function cleanUrl(u, baseUrl) {
  try {
    const x = new URL(u);
    const params = new URLSearchParams(x.search);
    if (params.has('repo')) params.set('repo', '<repo>');
    const qs = params.toString();
    return x.pathname + (qs ? '?' + qs : '');
  } catch { return u; }
}

function summarizeNet(net) {
  const ours = net.all.filter((e) => e.url.startsWith(net.base));
  const api = ours.filter((e) => { try { return new URL(e.url).pathname.startsWith('/api/'); } catch { return false; } });
  const done = ours.filter((e) => typeof e.doneTs === 'number');
  const wallMs = done.length ? round((Math.max(...done.map((e) => e.doneTs)) - Math.min(...ours.map((e) => e.ts))) * 1000, 1) : 0;
  const bytes = ours.reduce((s, e) => s + (e.bytes > 0 ? e.bytes : 0), 0);
  return {
    requests: ours.length,
    apiRequests: api.length,
    externalRequests: net.all.length - ours.length,
    bytes,
    wallMs,
    slowest: [...ours].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 3).map((e) => ({ url: cleanUrl(e.url, net.base), ms: e.ms || 0, status: e.status })),
    api: api.map((e) => ({ url: cleanUrl(e.url, net.base), ms: e.ms || 0, status: e.status, bytes: e.bytes > 0 ? e.bytes : 0, failed: e.failed || null })),
  };
}

async function evalValue(cdp, expression, awaitPromise = false) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面脚本异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown'));
  return r.result?.value;
}

async function waitUntil(cdp, condExpr, timeoutMs = 30000) {
  const expr = 'new Promise((resolve) => { const t0 = window.__bench.t0 ?? performance.now(); const start = performance.now(); const tick = () => { let ok = false; try { ok = !!(' + condExpr + '); } catch (e) {} if (ok) resolve({ ok: true, ms: Math.round((performance.now() - t0) * 10) / 10 }); else if (performance.now() - start > ' + timeoutMs + ') resolve({ ok: false, ms: -1 }); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); })';
  return await evalValue(cdp, expr, true);
}

async function startOp(cdp) {
  await evalValue(cdp, 'window.__bench.t0 = performance.now(); window.__bench.ltMark = window.__bench.longTasks.length; true');
}

async function longTaskStats(cdp) {
  const arr = await evalValue(cdp, 'window.__bench.longTasks.slice(window.__bench.ltMark || 0)');
  if (!Array.isArray(arr)) return { count: 0, sumMs: 0, maxMs: 0 };
  return {
    count: arr.length,
    sumMs: round(arr.reduce((s, x) => s + x.dur, 0), 1),
    maxMs: round(Math.max(0, ...arr.map((x) => x.dur)), 1),
  };
}

async function launchBrowser(profileDir, port) {
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-translate',
    '--disable-component-update', '--disable-default-apps', '--mute-audio',
    '--window-size=' + VIEWPORT.width + ',' + VIEWPORT.height,
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=' + port,
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  try {
    const info = await waitFor(async () => {
      const r = await fetch('http://127.0.0.1:' + port + '/json/version');
      return r.ok ? r.json() : null;
    }, { timeoutMs: 20000, intervalMs: 100, label: 'Edge CDP 就绪' });
    return { child, version: info.Browser, port };
  } catch (e) {
    await closeBrowser(child, profileDir);
    throw e;
  }
}

async function closeBrowser(child, profileDir) {
  if (child && child.exitCode === null) {
    try { child.kill(); } catch { /* ignore */ }
    if (process.platform === 'win32' && child.pid) {
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
    await waitFor(() => child.exitCode !== null, { timeoutMs: 4000, intervalMs: 50, label: 'Edge 退出' }).catch(() => {});
  }
  for (let i = 0; i < 6; i++) {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch { await sleep(150); }
  }
}

async function connectPage(port) {
  let res = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' });
  if (!res.ok) res = await fetch('http://127.0.0.1:' + port + '/json/new?about:blank');
  if (!res.ok) throw new Error('创建标签页失败: HTTP ' + res.status);
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const handlers = new Map();
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error')); else p.resolve(msg.result);
      return;
    }
    const list = handlers.get(msg.method);
    if (list) for (const fn of list) { try { fn(msg.params); } catch { /* ignore */ } }
  });
  return {
    send(method, params = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { pending.delete(id); reject(e); }
      });
    },
    on(method, fn) { const list = handlers.get(method) || []; list.push(fn); handlers.set(method, list); },
    close() { try { ws.close(); } catch { /* ignore */ } },
  };
}

async function openRepo(base, repoPath) {
  const r = await fetch(base + '/api/repos/open', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: repoPath }),
  });
  if (!r.ok) throw new Error('打开基准仓库失败: ' + (await r.text()));
}

async function initPage(cdp, baseUrl, repoPath) {
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', VIEWPORT);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_SCRIPT });
  // 在应用脚本执行前就写入仓库与主题，避免首屏加载与 localStorage 写入竞态（否则首屏启动会晚于测量窗口开始，污染 boot 计数）。
  const seed = 'try { localStorage.setItem("gitatlas.repo", ' + JSON.stringify(repoPath) + '); localStorage.setItem("gitatlas.theme", "dark"); } catch (e) {}';
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: seed });
  await cdp.send('Page.navigate', { url: baseUrl + '/' });
  const origin = new URL(baseUrl).origin;
  await waitFor(async () => {
    try { return await evalValue(cdp, 'location.origin === ' + JSON.stringify(origin) + ' && document.readyState === "complete"'); } catch { return false; }
  }, { timeoutMs: 20000, intervalMs: 50, label: '首次页面加载' });
  // 等首屏启动（打开仓库、历史列表、HEAD 详情）完全静默后再开始测量。
  await waitFor(async () => {
    try { return (await evalValue(cdp, 'document.querySelectorAll(".hist-row").length > 0 ? 1 : 0')) === 1; } catch { return false; }
  }, { timeoutMs: 20000, intervalMs: 50, label: '首屏预加载完成' });
  await sleep(700);
}

async function measureBoot(cdp, net) {
  await evalValue(cdp, 'window.__bench.firstHistAt = 0; window.__bench.longTasks.length = 0; window.__bench.ltMark = 0; true');
  net.reset();
  await cdp.send('Page.reload', { ignoreCache: false });
  let histReadyMs = -1;
  await waitFor(async () => {
    try {
      const v = await evalValue(cdp, 'window.__bench && window.__bench.firstHistAt > 0 ? window.__bench.firstHistAt : 0');
      if (v > 0) { histReadyMs = v; return true; }
      return false;
    } catch { return false; }
  }, { timeoutMs: 30000, intervalMs: 20, label: '历史视图首行出现' });
  const idle = await net.waitIdle({ idleMs: 450, timeoutMs: 15000 });
  await sleep(150);
  const page = await evalValue(cdp, '(() => { const n = performance.getEntriesByType("navigation")[0]; return { dcl: n ? Math.round(n.domContentLoadedEventEnd * 10) / 10 : null, load: n ? Math.round(n.loadEventEnd * 10) / 10 : null, domNodes: document.querySelectorAll("*").length, histRows: document.querySelectorAll(".hist-row").length, view: document.querySelector(".topbar__title")?.textContent || null }; })()');
  return { histReadyMs, ...page, longTasks: await longTaskStats(cdp), network: summarizeNet(net), networkIdle: idle };
}

async function measureCommit(cdp, net) {
  let click = await evalValue(cdp, '(() => { const rows = document.querySelectorAll(".hist-row"); if (rows.length < 2) return { ok: false }; const before = document.querySelector(".detail__subject")?.textContent || ""; rows[1].click(); return { ok: true, before }; })()');
  if (!click?.ok) throw new Error('历史视图行数不足');
  await waitUntil(cdp, '!!document.querySelector(".detail-wrap .detail__subject") && (document.querySelector(".detail-wrap .detail__subject")?.textContent || "") !== ' + JSON.stringify(click.before), 15000);
  await net.waitIdle({ idleMs: 350, timeoutMs: 15000 });

  await net.reset();
  await startOp(cdp);
  click = await evalValue(cdp, '(() => { const rows = document.querySelectorAll(".hist-row"); const before = document.querySelector(".detail__subject")?.textContent || ""; rows[0].click(); return { ok: true, before }; })()');
  const detail = await waitUntil(cdp, '!!document.querySelector(".detail-wrap .detail__subject") && (document.querySelector(".detail-wrap .detail__subject")?.textContent || "") !== ' + JSON.stringify(click.before), 20000);
  await evalValue(cdp, 'window.__bench.t0 = performance.now(); true');
  const fileClick = await evalValue(cdp, '(() => { const items = [...document.querySelectorAll(".file-item")]; const item = items.find((b) => b.textContent.includes("app.ts")) || items[0]; if (!item) return { ok: false, count: items.length }; item.click(); return { ok: true, count: items.length }; })()');
  if (!fileClick.ok) throw new Error('没有可点击的文件项');
  const diff = await waitUntil(cdp, 'document.querySelectorAll(".commit-file-diff .diff-line").length > 9000', 30000);
  await sleep(100);
  const idle = await net.waitIdle({ idleMs: 350, timeoutMs: 10000 });
  const page = await evalValue(cdp, '(() => { const d = document.querySelector(".commit-file-diff"); return { domNodes: document.querySelectorAll("*").length, diffLines: document.querySelectorAll(".commit-file-diff .diff-line").length, diffHeight: d ? Math.round(d.getBoundingClientRect().height) : 0, diffScrollHeight: d ? d.scrollHeight : 0, subject: document.querySelector(".detail__subject")?.textContent || "" }; })()');
  return { detailMs: detail.ms, diffMs: diff.ms, diffOk: diff.ok, ...page, longTasks: await longTaskStats(cdp), network: summarizeNet(net), networkIdle: idle };
}

async function measureBlame(cdp, net) {
  await evalValue(cdp, '(() => { const tab = [...document.querySelectorAll(".detail-tab")].find((b) => b.textContent.includes("Blame")); tab?.click(); return true; })()');
  await waitUntil(cdp, 'document.querySelector(".blame-wrap input")?.value === "app.ts"', 10000);
  await net.reset();
  await startOp(cdp);
  const click = await evalValue(cdp, '(() => { const btn = [...document.querySelectorAll(".blame-wrap button")].find((b) => b.textContent.includes("追溯")); if (!btn) return { ok: false }; btn.click(); return { ok: true }; })()');
  if (!click.ok) throw new Error('未找到 Blame 追溯按钮');
  const blame = await waitUntil(cdp, 'document.querySelectorAll(".blame__row").length >= 5000', 30000);
  await sleep(100);
  const idle = await net.waitIdle({ idleMs: 350, timeoutMs: 8000 });
  const page = await evalValue(cdp, '(() => { const w = document.querySelector(".blame"); return { domNodes: document.querySelectorAll("*").length, blameRows: document.querySelectorAll(".blame__row").length, blameHeight: w ? Math.round(w.getBoundingClientRect().height) : 0, blameScrollHeight: w ? w.scrollHeight : 0 }; })()');
  return { blameMs: blame.ms, blameOk: blame.ok, ...page, longTasks: await longTaskStats(cdp), network: summarizeNet(net), networkIdle: idle };
}

async function measureRefresh(cdp, net) {
  await net.reset();
  await startOp(cdp);
  const t0 = Date.now();
  await evalValue(cdp, 'document.querySelector(\'button[aria-label="刷新"]\')?.click(); true');
  const clickedAt = Date.now();
  while (Date.now() - clickedAt < 5000 && !net.all.some((e) => e.url.startsWith(net.base) && e.url.includes('/api/'))) await sleep(10);
  const sawApi = net.all.some((e) => e.url.startsWith(net.base) && e.url.includes('/api/'));
  const idle = await net.waitIdle({ idleMs: 600, timeoutMs: 20000 });
  const wallMs = Date.now() - t0;
  await sleep(150);
  const page = await evalValue(cdp, '({ domNodes: document.querySelectorAll("*").length, view: document.querySelector(".topbar__title")?.textContent || null })');
  return { wallMs, sawApi, networkIdle: idle, ...page, longTasks: await longTaskStats(cdp), network: summarizeNet(net) };
}

function traceSize(traceFile) {
  try { return fs.statSync(traceFile).size; } catch { return 0; }
}
function traceStarts(traceFile, fromByte) {
  let buf;
  try { buf = fs.readFileSync(traceFile); } catch { return 0; }
  if (fromByte >= buf.length) return 0;
  return (buf.subarray(fromByte).toString('utf8').match(/"event":"start"/g) || []).length;
}

async function main() {
  let srvA = null, srvB = null, browserA = null, browserB = null, cdpA = null, cdpB = null;
  let edgeVersion = null;
  try {
    // ---------- 第一遍：无 trace，测真实体验指标 ----------
    srvA = await startBenchServer({ root: REPO_ROOT, port: args.port ? Number(args.port) : await getFreePort(), logFile: path.join(fix.dir, 'server-ui-latency.log') });
    await openRepo(srvA.baseUrl, fix.ui);
    browserA = await launchBrowser(PROFILE_A, await getFreePort());
    edgeVersion = browserA.version;
    cdpA = await connectPage(browserA.port);
    const netA = new NetworkTracker(srvA.baseUrl);
    netA.attach(cdpA);
    await initPage(cdpA, srvA.baseUrl, fix.ui);
    const results = [];
    for (let i = 0; i < runs; i++) {
      const boot = await measureBoot(cdpA, netA);
      const commit = await measureCommit(cdpA, netA);
      const blame = await measureBlame(cdpA, netA);
      const refresh = await measureRefresh(cdpA, netA);
      results.push({ run: i + 1, boot, commit, blame, refresh });
      console.log('[ui] run ' + (i + 1) + '/' + runs + ' boot=' + boot.histReadyMs + 'ms diff=' + commit.diffMs + 'ms(detail ' + commit.detailMs + 'ms) blame=' + blame.blameMs + 'ms refresh=' + refresh.wallMs + 'ms refreshApi=' + refresh.network.apiRequests + ' domDiff=' + commit.domNodes + ' domBlame=' + blame.domNodes);
    }
    cdpA.close(); cdpA = null;
    await closeBrowser(browserA.child, PROFILE_A); browserA = null;
    await srvA.stop(); srvA = null;

    // ---------- 第二遍：trace 服务，仅统计启动与刷新的 git 进程数 ----------
    fs.rmSync(fix.trace, { force: true });
    srvB = await startBenchServer({ root: REPO_ROOT, port: await getFreePort(), env: { GIT_TRACE2_EVENT: fix.trace.replace(/\\/g, '/') }, logFile: path.join(fix.dir, 'server-ui-trace.log') });
    await openRepo(srvB.baseUrl, fix.ui);
    browserB = await launchBrowser(PROFILE_B, await getFreePort());
    cdpB = await connectPage(browserB.port);
    const netB = new NetworkTracker(srvB.baseUrl);
    netB.attach(cdpB);
    await initPage(cdpB, srvB.baseUrl, fix.ui);
    await sleep(250);
    netB.reset();
    await evalValue(cdpB, 'window.__bench.firstHistAt = 0; window.__bench.longTasks.length = 0; true');
    const beforeBoot = traceSize(fix.trace);
    await cdpB.send('Page.reload', { ignoreCache: false });
    await waitFor(async () => {
      try { return (await evalValue(cdpB, 'window.__bench && window.__bench.firstHistAt > 0 ? 1 : 0')) === 1; } catch { return false; }
    }, { timeoutMs: 30000, intervalMs: 25, label: 'trace 启动就绪' });
    await netB.waitIdle({ idleMs: 500, timeoutMs: 15000 });
    await sleep(200);
    const bootTraceGit = traceStarts(fix.trace, beforeBoot);
    const beforeRefresh = traceSize(fix.trace);
    await netB.reset();
    await evalValue(cdpB, 'document.querySelector(\'button[aria-label="刷新"]\')?.click(); true');
    const tr0 = Date.now();
    while (Date.now() - tr0 < 5000 && !netB.all.some((e) => e.url.startsWith(netB.base) && e.url.includes('/api/'))) await sleep(10);
    await netB.waitIdle({ idleMs: 600, timeoutMs: 20000 });
    await sleep(250);
    const refreshTraceGit = traceStarts(fix.trace, beforeRefresh);
    console.log('[ui] trace git 进程：boot=' + bootTraceGit + ' refresh=' + refreshTraceGit);
    const trace = { bootGitProcesses: bootTraceGit, refreshGitProcesses: refreshTraceGit };
    cdpB.close(); cdpB = null;
    await closeBrowser(browserB.child, PROFILE_B); browserB = null;
    await srvB.stop(); srvB = null;

    // ---------- 汇总 ----------
    const med = (pick) => round(median(results.map(pick)));
    const summary = {
      bootHistReadyMs: med((r) => r.boot.histReadyMs),
      bootLoadMs: med((r) => r.boot.load),
      bootDomNodes: med((r) => r.boot.domNodes),
      bootRequests: med((r) => r.boot.network.requests),
      bootApiRequests: med((r) => r.boot.network.apiRequests),
      commitDetailMs: med((r) => r.commit.detailMs),
      commitDiffMs: med((r) => r.commit.diffMs),
      commitDiffLines: med((r) => r.commit.diffLines),
      commitDiffHeight: med((r) => r.commit.diffHeight),
      commitDomNodes: med((r) => r.commit.domNodes),
      commitApiRequests: med((r) => r.commit.network.apiRequests),
      blameMs: med((r) => r.blame.blameMs),
      blameRows: med((r) => r.blame.blameRows),
      blameDomNodes: med((r) => r.blame.domNodes),
      refreshWallMs: med((r) => r.refresh.wallMs),
      refreshNetworkMs: med((r) => r.refresh.network.wallMs),
      refreshApiRequests: med((r) => r.refresh.network.apiRequests),
    };
    const out = {
      tag,
      kind: 'ui',
      generatedAt: new Date().toISOString(),
      env: { node: process.version, platform: process.platform, arch: process.arch, edge: edgeVersion, viewport: VIEWPORT },
      fixture: { repo: fix.ui, commits: 2, appLines: 5000, diffLines: 10000, blameLines: 5000 },
      runs: results,
      summary,
      trace,
      notes: [
        '无头 Edge + CDP 驱动真实构建产物（dist/web），由 bench 自起的测试服务提供；视口 1280×800、DPR 1、深色主题。',
        'bootHistReadyMs：reload 后到页面内首次出现 .hist-row 的耗时（performance.now）；commitDetailMs：点击 HEAD 行到详情标题变化；commitDiffMs：点击 app.ts 文件项到 10k 行 diff 渲染完成；blameMs：点击“追溯”到 5000 行 blame 出现；refreshWallMs：点击刷新到同源请求静默 600ms。',
        'longTasks 来自 PerformanceObserver("longtask")；DOM 节点数与 diff/blame 行数、API 请求数为确定性指标，绝对耗时受本机负载影响。',
        '启动前会先加载一次页面写入 localStorage（gitatlas.repo / theme=dark），因此 boot 测量时静态资源已进缓存。',
        'trace 服务单独设置 GIT_TRACE2_EVENT，仅用于统计操作窗口内 git 进程启动数，不用于计时。',
      ],
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
    console.log('[ui] summary ' + JSON.stringify(summary));
    console.log('[ui] 已写入 ' + outFile);
  } finally {
    try { cdpA?.close(); } catch { /* ignore */ }
    try { cdpB?.close(); } catch { /* ignore */ }
    if (browserA) await closeBrowser(browserA.child, PROFILE_A);
    if (browserB) await closeBrowser(browserB.child, PROFILE_B);
    if (srvA) await srvA.stop();
    if (srvB) await srvB.stop();
    await forgetRecent(fix.ui);
    await forgetRecent(fix.big);
    if (!process.env.GITATLAS_KEEP_TRACE) { try { fs.rmSync(fix.trace, { force: true }); } catch { /* ignore */ } }
  }
}
main().catch((e) => { console.error('[ui] 失败: ' + (e?.stack || e)); process.exit(1); });
