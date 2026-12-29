// 基准脚本共用工具：空闲端口、启动/停止独立测试服务、等待条件。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100, label = 'condition' } = {}) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(intervalMs);
  }
  throw new Error('等待超时: ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

export async function startBenchServer({ root, port, env = {}, logFile }) {
  const p = port || (await getFreePort());
  const log = logFile ? fs.openSync(logFile, 'w') : null;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: root,
    env: { ...process.env, PORT: String(p), HOST: '127.0.0.1', ...env },
    stdio: ['ignore', log === null ? 'ignore' : log, log === null ? 'ignore' : log],
    windowsHide: true,
  });
  child.on('error', () => {});
  const baseUrl = 'http://127.0.0.1:' + p;
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('服务进程提前退出，退出码 ' + child.exitCode);
      const r = await fetch(baseUrl + '/api/health');
      return r.ok;
    }, { timeoutMs: 20000, intervalMs: 150, label: 'bench server health' });
  } catch (e) {
    try { child.kill(); } catch { /* ignore */ }
    throw e;
  }
  return {
    baseUrl,
    port: p,
    child,
    logFile: logFile || null,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await waitFor(() => child.exitCode !== null, { timeoutMs: 3000, intervalMs: 50, label: 'server exit' }).catch(() => {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        }
      });
    },
  };
}

// 基准仓库不应留在日常服务（3210）的“最近仓库”里；失败不影响基准结果。
export async function forgetRecent(repoPath, base = 'http://127.0.0.1:3210') {
  try {
    await fetch(base + '/api/repos/remove-recent', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: repoPath }), signal: AbortSignal.timeout(3000),
    });
  } catch { /* 3210 未运行或已移除都无妨 */ }
}

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const i = a.indexOf('=');
    if (i === -1) out[a.slice(2)] = true;
    else out[a.slice(2, i)] = a.slice(i + 1);
  }
  return out;
}

export function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}
