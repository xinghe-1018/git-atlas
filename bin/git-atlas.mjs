#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

const HELP = `GitAtlas ${pkg.version} — 可视化的 Git 工作台

用法：
  git-atlas [选项]

选项：
  -p, --port <端口>   监听端口（默认 3210，也可用环境变量 PORT）
      --no-open       启动后不自动打开浏览器
  -h, --help          显示帮助
  -v, --version       显示版本

环境变量：
  PORT                 监听端口
  GIT_ATLAS_HOME       状态目录（默认 ~/.git-atlas）
  GIT_ATLAS_NO_OPEN    设为 1 时不自动打开浏览器

启动后在浏览器访问 http://127.0.0.1:<端口>；按 Ctrl+C 停止服务。
`;

function fail(message) {
  console.error(`git-atlas: ${message}`);
  process.exit(1);
}

function parsePort(raw) {
  if (!/^\d+$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 65535) {
    fail('端口必须是 1–65535 的数字');
  }
  return Number(raw);
}

const argv = process.argv.slice(2);
let port = parsePort(process.env.PORT || 3210);
const host = process.env.HOST || '127.0.0.1';
let openBrowser = !(process.env.GIT_ATLAS_NO_OPEN || process.env.CI);

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '-h' || arg === '--help') {
    console.log(HELP);
    process.exit(0);
  } else if (arg === '-v' || arg === '--version') {
    console.log(pkg.version);
    process.exit(0);
  } else if (arg === '--no-open') {
    openBrowser = false;
  } else if (arg === '--open') {
    openBrowser = true;
  } else if (arg === '-p' || arg === '--port') {
    const value = argv[i + 1];
    if (value === undefined) fail('--port 需要端口号');
    port = parsePort(value);
    i += 1;
  } else if (arg.startsWith('--port=')) {
    port = parsePort(arg.slice(7));
  } else if (arg === '--') {
    continue;
  } else {
    fail(`未知参数 ${arg}（使用 --help 查看用法）`);
  }
}

const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
const url = `http://${displayHost}:${port}`;

function openInBrowser(target) {
  try {
    const [command, args] =
      process.platform === 'win32'
        ? ['explorer.exe', [target]]
        : process.platform === 'darwin'
          ? ['open', [target]]
          : ['xdg-open', [target]];
    const opener = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    opener.on('error', () => {});
    opener.unref();
  } catch {
    /* 打不开浏览器时不影响服务，终端里已打印地址 */
  }
}

let tsxLoader;
try {
  tsxLoader = import.meta.resolve('tsx');
} catch {
  tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
}

console.log(`GitAtlas ${pkg.version}  →  ${url}`);
if (openBrowser) console.log('正在启动，随后会在浏览器打开；按 Ctrl+C 停止。');
else console.log('按 Ctrl+C 停止。');

const child = spawn(process.execPath, ['--import', tsxLoader, path.join(root, 'server', 'index.ts')], {
  stdio: 'inherit',
  env: { ...process.env, PORT: String(port), HOST: host },
});

child.on('error', (err) => fail(`启动失败：${err.message}`));

let healthTimer;
if (openBrowser) {
  const startedAt = Date.now();
  let opened = false;
  healthTimer = setInterval(() => {
    if (opened || Date.now() - startedAt > 20_000) {
      clearInterval(healthTimer);
      return;
    }
    const req = http.get(`${url}/api/health`, { timeout: 600 }, (res) => {
      res.resume();
      if (res.statusCode === 200 && !opened) {
        opened = true;
        clearInterval(healthTimer);
        openInBrowser(url);
      }
    });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
  }, 250);
  healthTimer.unref?.();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on('exit', (code, signal) => {
  if (healthTimer) clearInterval(healthTimer);
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
