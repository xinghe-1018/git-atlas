import { execFileSync } from 'node:child_process';

/** Windows 系统（WinINET）代理设置的解析结果。 */
export interface WinInetProxySettings {
  enabled: boolean;
  server: string | null;
  override: string | null;
}

export interface ParsedProxyServer {
  http: string | null;
  https: string | null;
  all: string | null;
}

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const CACHE_TTL_MS = 30_000;

let cachedAt = 0;
let cachedSettings: WinInetProxySettings | null = null;

/** 解析 `reg query` 的输出（ProxyEnable / ProxyServer / ProxyOverride）。纯函数，便于单测。 */
export function parseRegQueryOutput(output: string): WinInetProxySettings {
  let enabled = false;
  let server: string | null = null;
  let override: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1];
    const value = m[2].trim();
    if (name === 'ProxyEnable') {
      enabled = value === '1' || /^0x0*1$/i.test(value);
    } else if (name === 'ProxyServer') {
      server = value || null;
    } else if (name === 'ProxyOverride') {
      override = value || null;
    }
  }
  return { enabled, server, override };
}

/** 把 `127.0.0.1:7890` 或 `http=...;https=...` 规范成 git/curl 能识别的代理 URL。 */
export function parseProxyServer(raw: string | null | undefined): ParsedProxyServer {
  const empty: ParsedProxyServer = { http: null, https: null, all: null };
  if (!raw) return empty;
  const value = raw.trim();
  if (!value) return empty;
  if (value.includes('=')) {
    const map = new Map<string, string>();
    for (const part of value.split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const key = part.slice(0, i).trim().toLowerCase();
      const val = part.slice(i + 1).trim();
      if (key && val) map.set(key, val);
    }
    const http = normalizeProxyUrl(map.get('http') ?? map.get('https') ?? null, 'http');
    const https = normalizeProxyUrl(map.get('https') ?? map.get('http') ?? null, 'http');
    const socks = normalizeProxyUrl(map.get('socks') ?? null, 'socks5h');
    return { http, https, all: socks ?? https ?? http };
  }
  const url = normalizeProxyUrl(value, 'http');
  return { http: url, https: url, all: url };
}

export function normalizeProxyUrl(raw: string | null | undefined, defaultScheme = 'http'): string | null {
  if (!raw) return null;
  const value = raw.trim().replace(/\/+$/, '');
  if (!value) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `${defaultScheme}://${value}`;
}

/** 把 Windows 的绕过列表（分号分隔）转成 NO_PROXY 使用的逗号分隔。 */
export function parseNoProxy(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split(/[;,]/).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts.join(',') : null;
}

/** 读取 Windows 当前用户的系统代理（WinINET）。非 Windows 或读取失败时返回 null。 */
export function readWindowsSystemProxy(force = false): WinInetProxySettings | null {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (!force && cachedSettings && now - cachedAt < CACHE_TTL_MS) return cachedSettings;
  try {
    const out = execFileSync('reg', ['query', REG_KEY], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    cachedSettings = parseRegQueryOutput(out);
    cachedAt = now;
    return cachedSettings;
  } catch {
    cachedSettings = null;
    cachedAt = now;
    return null;
  }
}

/**
 * 网络类 git 子进程需要的代理环境变量。
 * 优先尊重已有的 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（含小写）；没有时在 Windows 上读取系统代理。
 * 这样从桌面/服务启动的 Node 进程无需手动设置环境变量，git clone/fetch/push 也能走系统代理。
 */
export function gitProxyEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy) {
    return {};
  }
  const settings = readWindowsSystemProxy();
  if (!settings || !settings.enabled || !settings.server) return {};
  const parsed = parseProxyServer(settings.server);
  if (!parsed.http && !parsed.https && !parsed.all) return {};
  const out: Record<string, string> = {};
  const https = parsed.https ?? parsed.all;
  const http = parsed.http ?? parsed.all;
  if (https) { out.HTTPS_PROXY = https; out.https_proxy = https; }
  if (http) { out.HTTP_PROXY = http; out.http_proxy = http; }
  if (parsed.all) { out.ALL_PROXY = parsed.all; out.all_proxy = parsed.all; }
  const noProxy = parseNoProxy(settings.override);
  if (noProxy) { out.NO_PROXY = noProxy; out.no_proxy = noProxy; }
  return out;
}

/** 仅供测试：清空系统代理缓存。 */
export function resetProxyCache(): void {
  cachedAt = 0;
  cachedSettings = null;
}
