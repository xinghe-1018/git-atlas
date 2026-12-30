import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { runGit } from './exec.ts';
import { gitProxyEnv } from './proxy.ts';
import { normPath } from './repo-paths.ts';
import { openRepoWithStatus } from './repo.ts';
import {
  clearGithubAuth, githubAuthConfigEnv, readGithubAuth, readGithubToken, writeGithubAuth,
} from './github-auth.ts';
import type {
  GithubRepo, GithubReposResult, GithubStatus, GithubUser, RepoInfo, WorktreeStatus,
} from '../../shared/types.ts';

const DEFAULT_API = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 20_000;

function apiBase(): string {
  return (process.env.GIT_ATLAS_GITHUB_API || DEFAULT_API).replace(/\/+$/, '');
}

/** 克隆地址前缀；仅用于本地联调/测试（GIT_ATLAS_GITHUB_CLONE_BASE），默认 https://github.com。 */
function cloneBase(): string {
  return (process.env.GIT_ATLAS_GITHUB_CLONE_BASE || 'https://github.com').replace(/\/+$/, '');
}

interface RawUser {
  login?: unknown;
  name?: unknown;
  avatar_url?: unknown;
  html_url?: unknown;
}

interface RawRepo {
  id?: unknown;
  name?: unknown;
  full_name?: unknown;
  owner?: { login?: unknown } | null;
  private?: unknown;
  fork?: unknown;
  archived?: unknown;
  clone_url?: unknown;
  html_url?: unknown;
  default_branch?: unknown;
  description?: unknown;
  language?: unknown;
  stargazers_count?: unknown;
  updated_at?: unknown;
  pushed_at?: unknown;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function toUser(raw: RawUser): GithubUser {
  return {
    login: asString(raw.login) ?? '',
    name: asString(raw.name),
    avatarUrl: asString(raw.avatar_url),
    htmlUrl: asString(raw.html_url),
  };
}

function toRepo(raw: RawRepo): GithubRepo | null {
  const fullName = asString(raw.full_name);
  const name = asString(raw.name) ?? (fullName ? fullName.split('/')[1] : null);
  if (!name) return null;
  const owner = asString(raw.owner?.login) ?? (fullName ? fullName.split('/')[0] : '');
  const full = fullName ?? (owner ? `${owner}/${name}` : name);
  return {
    id: typeof raw.id === 'number' ? raw.id : 0,
    name,
    fullName: full,
    owner,
    private: raw.private === true,
    fork: raw.fork === true,
    archived: raw.archived === true,
    cloneUrl: asString(raw.clone_url) ?? `https://github.com/${full}.git`,
    htmlUrl: asString(raw.html_url) ?? `https://github.com/${full}`,
    defaultBranch: asString(raw.default_branch) ?? 'main',
    description: asString(raw.description),
    language: asString(raw.language),
    stars: typeof raw.stargazers_count === 'number' ? raw.stargazers_count : 0,
    updatedAt: asString(raw.updated_at),
    pushedAt: asString(raw.pushed_at),
  };
}

export interface ApiResponse<T> {
  data: T;
  hasNext: boolean;
  /** 从 Link rel="last" 解析出的最后一页页码（per_page=1 时即总数）；无法判断时为 null。 */
  total: number | null;
}

function lastPageFromLink(link: string): number | null {
  const m = /<([^>]+)>;\s*rel="last"/.exec(link);
  if (!m) return null;
  try {
    const page = new URL(m[1]).searchParams.get('page');
    const n = page ? Number(page) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export async function apiRequest<T>(
  pathname: string,
  opts: { token?: string | null; timeoutMs?: number } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'git-atlas',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let res: Response;
  try {
    res = await fetch(`${apiBase()}${pathname}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, '无法连接 GitHub，请检查网络后重试。', { code: 'GITHUB_UNREACHABLE' });
  }
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  if (res.ok) {
    const link = res.headers.get('link') || '';
    const hasNext = /rel="next"/.test(link);
    const fromLink = lastPageFromLink(link);
    const total = fromLink ?? (Array.isArray(body) ? body.length : null);
    return { data: body as T, hasNext, total };
  }
  const msg = body && typeof body === 'object' ? asString((body as Record<string, unknown>).message) : null;
  if (res.status === 401) {
    throw new HttpError(401, 'GitHub 登录已失效或令牌无效，请重新登录。', { code: 'GITHUB_AUTH' });
  }
  if (res.status === 403 || res.status === 429) {
    throw new HttpError(429, 'GitHub 请求太频繁或没有权限，请稍后再试。', { code: 'GITHUB_RATE_LIMIT', detail: msg ?? undefined });
  }
  if (res.status === 404) {
    throw new HttpError(404, 'GitHub 仓库不存在或没有权限访问。', { code: 'GITHUB_NOT_FOUND' });
  }
  throw new HttpError(502, `GitHub 返回错误（${res.status}）`, { code: 'GITHUB_API_ERROR', detail: msg ?? undefined });
}

function requireToken(): string {
  const token = readGithubToken();
  if (!token) throw new HttpError(401, '请先登录 GitHub。', { code: 'GITHUB_LOGIN_REQUIRED' });
  return token;
}

export function getGithubStatus(): GithubStatus {
  const auth = readGithubAuth();
  if (!auth) return { authenticated: false, user: null };
  return {
    authenticated: true,
    user: { login: auth.login, name: auth.name, avatarUrl: auth.avatarUrl, htmlUrl: auth.htmlUrl },
  };
}

export function validateGithubToken(raw: unknown): string {
  if (typeof raw !== 'string') throw badRequest('请输入 GitHub 令牌');
  const token = raw.trim();
  if (!token) throw badRequest('请输入 GitHub 令牌');
  if (/\s/.test(token) || token.length < 20 || token.length > 512) throw badRequest('令牌格式不正确，请检查后重试');
  return token;
}

/** 用 Personal Access Token 登录：先向 GitHub 校验，再存到本机状态目录；令牌永不回传。 */
export async function loginGithub(input: { token?: unknown }): Promise<GithubStatus> {
  const token = validateGithubToken(input?.token);
  const res = await apiRequest<RawUser>('/user', { token });
  const user = toUser(res.data ?? {});
  if (!user.login) throw new HttpError(502, 'GitHub 返回了无法识别的用户信息。', { code: 'GITHUB_API_ERROR' });
  writeGithubAuth({
    token,
    login: user.login,
    name: user.name,
    avatarUrl: user.avatarUrl,
    htmlUrl: user.htmlUrl,
    savedAt: Date.now(),
  });
  return { authenticated: true, user };
}

export function logoutGithub(): GithubStatus {
  clearGithubAuth();
  return { authenticated: false, user: null };
}

export async function listGithubRepos(input: { query?: unknown; page?: unknown } = {}): Promise<GithubReposResult> {
  const token = requireToken();
  const auth = readGithubAuth();
  const login = auth?.login ?? '';
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const rawPage = typeof input.page === 'number' ? input.page : Number(input.page ?? 1);
  const page = Number.isFinite(rawPage) ? Math.min(50, Math.max(1, Math.trunc(rawPage))) : 1;
  if (query) {
    const q = login ? `${query} user:${login}` : query;
    const res = await apiRequest<{ items?: RawRepo[]; total_count?: number }>(
      `/search/repositories?q=${encodeURIComponent(q)}&per_page=50&page=${page}`,
      { token },
    );
    const repos = (res.data?.items ?? []).map(toRepo).filter((r): r is GithubRepo => r !== null);
    const total = typeof res.data?.total_count === 'number' ? res.data.total_count : undefined;
    return { repos, page, hasMore: res.hasNext, ...(total !== undefined ? { total } : {}) };
  }
  const perPage = 100;
  const res = await apiRequest<RawRepo[]>(
    `/user/repos?per_page=${perPage}&page=${page}&sort=updated&direction=desc&affiliation=owner,collaborator,organization_member`,
    { token },
  );
  const raw = Array.isArray(res.data) ? res.data : [];
  const repos = raw.map(toRepo).filter((r): r is GithubRepo => r !== null);
  return { repos, page, hasMore: res.hasNext || raw.length >= perPage };
}

function isEmptyDir(dir: string): boolean {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function exists(dir: string): boolean {
  try { fs.statSync(dir); return true; } catch { return false; }
}

function uniqueImportDir(root: string, repoName: string): string {
  let candidate = path.join(root, repoName);
  let n = 2;
  while (exists(candidate) && !isEmptyDir(candidate)) {
    candidate = path.join(root, `${repoName}-${n}`);
    n += 1;
  }
  return candidate;
}

export interface GithubImportResult {
  repo: RepoInfo;
  status: WorktreeStatus;
}

/** 从 GitHub 直接导入（克隆）自己的仓库：默认放到 ~/GitAtlas/<repo>（重名自动加序号）。 */
export async function importGithubRepo(input: { fullName?: unknown; path?: unknown; branch?: unknown }): Promise<GithubImportResult> {
  const token = requireToken();
  const rawFull = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(rawFull);
  if (!m || m[1] === '.' || m[1] === '..' || m[2] === '.' || m[2] === '..') {
    throw badRequest('仓库名称格式应为 owner/repo');
  }
  const owner = m[1];
  const repoName = m[2].replace(/\.git$/, '');
  if (!repoName) throw badRequest('仓库名称格式应为 owner/repo');
  const fullName = `${owner}/${repoName}`;

  let branch: string | null = null;
  if (typeof input.branch === 'string' && input.branch.trim()) {
    branch = input.branch.trim();
    if (branch.startsWith('-') || /[\0\n\r]/.test(branch)) throw badRequest('无效的分支名');
  }

  const explicit = typeof input.path === 'string' && input.path.trim() !== '';
  let dest: string;
  if (explicit) {
    dest = normPath(path.resolve(os.homedir(), (input.path as string).trim()));
    if (exists(dest)) {
      if (!isEmptyDir(dest)) throw badRequest(`目标目录已存在且不是空的：${dest}`);
    }
  } else {
    dest = uniqueImportDir(path.join(os.homedir(), 'GitAtlas'), repoName);
  }
  const destWasEmpty = !exists(dest) || isEmptyDir(dest);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const jobEnv = { GIT_TERMINAL_PROMPT: '0', ...gitProxyEnv(), ...githubAuthConfigEnv(token) };
  const args = ['clone'];
  if (branch) args.push('--branch', branch);
  args.push('--', `${cloneBase()}/${fullName}.git`, dest);
  const r = await runGit(os.homedir(), args, { timeoutMs: 300_000, env: jobEnv });
  if (r.code !== 0) {
    if (destWasEmpty) { try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ } }
    const errText = (r.stderr || r.stdout || '').trim();
    let message = firstLine(errText || '导入失败');
    if (/Authentication failed|could not read Username|Repository not found|returned error: 403|returned error: 404|Permission denied/i.test(errText)) {
      message = '无法访问这个 GitHub 仓库，请确认登录有效并且有权限。';
    } else if (/not found in upstream origin/i.test(errText)) {
      message = '这个仓库里没有找到指定的分支。';
    } else if (/Connection reset|Could not resolve host|Failed to connect|Connection timed out|unable to access|Empty reply from server|SSL|TLS|Recv failure|Send failure/i.test(errText)) {
      message = '连接 GitHub 失败，请检查网络或系统代理后重试。';
    }
    throw new HttpError(422, message, { code: 'GITHUB_IMPORT_FAILED', detail: errText, command: r.command });
  }
  const { repo, status } = await openRepoWithStatus(dest);
  return { repo, status };
}
