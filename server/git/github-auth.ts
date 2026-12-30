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

const ASKPASS_MJS = [
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  "const prompt = process.argv[2] || '';",
  "if (!/github\\.com/i.test(prompt)) { process.stdout.write(''); process.exit(0); }",
  "const dir = process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');",
  "let token = '';",
  "try { token = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8')).github.token || ''; } catch { token = ''; }",
  "if (/username/i.test(prompt)) process.stdout.write('x-access-token');",
  "else process.stdout.write(token);",
  '',
].join('\n');

/**
 * 准备 GIT_ASKPASS 脚本：令牌只保存在状态目录的 credentials.json 中，由 askpass 进程按需读取；
 * 不放进 git 环境变量，因此仓库钩子/子进程无法从 env 继承 PAT。脚本只对 github.com 的提示作答。
 */
export function githubAskpassScript(): string {
  const dir = process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
  fs.mkdirSync(dir, { recursive: true });
  const mjs = path.join(dir, 'askpass.mjs');
  const content = ASKPASS_MJS;
  let existing = '';
  try { existing = fs.readFileSync(mjs, 'utf8'); } catch { existing = ''; }
  if (existing !== content) fs.writeFileSync(mjs, content, { encoding: 'utf8', mode: 0o700 });
  try { fs.chmodSync(mjs, 0o700); } catch { /* Windows 忽略 */ }
  if (process.platform !== 'win32') return mjs;
  const cmd = path.join(dir, 'askpass.cmd');
  const node = process.execPath.replace(/"/g, '""');
  // .cmd 只在 Windows 作为 GIT_ASKPASS 入口；内容不含令牌。
  const wrapper = '@echo off\r\n"' + node + '" "%~dp0askpass.mjs" %*\r\n';
  let existingCmd = '';
  try { existingCmd = fs.readFileSync(cmd, 'utf8'); } catch { existingCmd = ''; }
  if (existingCmd !== wrapper) fs.writeFileSync(cmd, wrapper, { encoding: 'utf8' });
  return cmd;
}

/**
 * 生成 git 认证环境变量：通过 GIT_ASKPASS 提供凭据（仅对 https://github.com/ 生效），
 * 不使用 http.extraheader 的 GIT_CONFIG_* 注入，避免 hook 子进程继承令牌。
 */
export function githubAuthConfigEnv(token?: string | null): Record<string, string> {
  const t = token === undefined ? readGithubToken() : token;
  if (!t) return {};
  return { GIT_ASKPASS: githubAskpassScript(), GIT_ASKPASS_REQUIRE: 'force' };
}