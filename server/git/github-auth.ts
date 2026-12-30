import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 保存在本机状态目录中的 GitHub 登录信息；令牌只落盘在本机，不写进 git 配置、仓库 URL 或操作日志。 */
export interface StoredGithubAuth {
  token: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  htmlUrl: string | null;
  savedAt: number;
}

interface CredentialsFile {
  version: 1;
  github?: StoredGithubAuth;
}

export function githubCredentialsFile(): string {
  const dir = process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
  return path.join(dir, 'credentials.json');
}

export function readGithubAuth(): StoredGithubAuth | null {
  try {
    const raw = JSON.parse(fs.readFileSync(githubCredentialsFile(), 'utf8')) as Partial<CredentialsFile> | null;
    const g = raw && typeof raw === 'object' ? raw.github : undefined;
    if (!g || typeof g !== 'object') return null;
    if (typeof g.token !== 'string' || !g.token.trim()) return null;
    if (typeof g.login !== 'string' || !g.login.trim()) return null;
    return {
      token: g.token,
      login: g.login,
      name: typeof g.name === 'string' ? g.name : null,
      avatarUrl: typeof g.avatarUrl === 'string' ? g.avatarUrl : null,
      htmlUrl: typeof g.htmlUrl === 'string' ? g.htmlUrl : null,
      savedAt: typeof g.savedAt === 'number' && Number.isFinite(g.savedAt) ? g.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function readGithubToken(): string | null {
  return readGithubAuth()?.token ?? null;
}

export function writeGithubAuth(auth: StoredGithubAuth): void {
  const file = githubCredentialsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data: CredentialsFile = { version: 1, github: auth };
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 上忽略 */ }
}

export function clearGithubAuth(): void {
  try { fs.rmSync(githubCredentialsFile(), { force: true }); } catch { /* ignore */ }
}

/**
 * 生成仅对 https://github.com/ 生效的 git 认证环境变量（HTTP extraheader）。
 * 传 token 可显式指定（登录校验前）；不传则读取本机已保存的令牌；未登录返回 {}。
 * 这些环境变量不会被记录进操作日志。
 */
export function githubAuthConfigEnv(token?: string | null): Record<string, string> {
  const t = token === undefined ? readGithubToken() : token;
  if (!t) return {};
  const basic = Buffer.from(`x-access-token:${t}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}
