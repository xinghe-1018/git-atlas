import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, runGit } from './exec.ts';
import { HttpError, badRequest } from '../errors.ts';
import type { FsListResult, RecentRepo, RepoInfo, WorktreeStatus } from '../../shared/types.ts';
import { normPath, samePath, isDir, pathExists, resolveRepoPaths, detectOperation } from './repo-paths.ts';
import { getSnapshot, freshSnapshot } from './session.ts';

const STATE_DIR = process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
const REGISTRY_FILE = path.join(STATE_DIR, 'repos.json');

export { normPath, samePath, isDir, pathExists, detectOperation };

function readRegistry(): RecentRepo[] {
  try {
    const raw = fs.readFileSync(REGISTRY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as RecentRepo[];
  } catch { /* ignore */ }
  return [];
}

function writeRegistry(list: RecentRepo[]): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(list.slice(0, 50), null, 2), 'utf8');
  } catch { /* ignore */ }
}

export function listRecent(): RecentRepo[] {
  return readRegistry()
    .map((r) => ({ ...r, exists: isDir(r.path) }))
    .sort((a, b) => b.lastOpened - a.lastOpened);
}

export function rememberRepo(repoPath: string): void {
  const p = normPath(repoPath);
  const list = readRegistry().filter((r) => !samePath(r.path, p));
  list.unshift({ path: p, name: path.basename(p), lastOpened: Date.now() });
  writeRegistry(list);
}

export function forgetRepo(repoPath: string): void {
  const p = normPath(repoPath);
  writeRegistry(readRegistry().filter((r) => !samePath(r.path, p)));
}

/** 校验并返回仓库根目录（绝对路径）。只允许已登记的仓库；纯文件系统校验，不启动 git。 */
export async function requireRepo(repoPath: unknown): Promise<string> {
  if (typeof repoPath !== 'string' || repoPath.trim() === '') {
    throw badRequest('缺少 repo 参数（仓库路径）');
  }
  const p = normPath(repoPath.trim());
  if (!isDir(p)) {
    throw badRequest(`仓库目录不存在：${p}`);
  }
  const registered = readRegistry().some((r) => samePath(r.path, p));
  if (!registered) {
    throw new HttpError(400, '该仓库尚未在 GitAtlas 中打开，请先打开仓库', { code: 'REPO_NOT_OPEN' });
  }
  if (resolveRepoPaths(p)) return p;
  // 已登记路径的 .git 暂不可直接解析（例如登记的是仓库内子目录）：退回 git 解析一次
  const r = await runGit(p, ['rev-parse', '--show-toplevel'], { silent: true });
  if (r.code !== 0) {
    throw badRequest(`不是有效的 Git 仓库：${p}`, r.stderr.trim());
  }
  const top = normPath(r.stdout.trim());
  if (!resolveRepoPaths(top)) throw badRequest(`不是有效的 Git 仓库：${p}`);
  if (!samePath(top, p)) rememberRepo(top);
  return top;
}

export async function getTopLevel(p: string): Promise<string> {
  const paths = resolveRepoPaths(normPath(p));
  if (paths) return paths.top;
  const out = await git(p, ['rev-parse', '--show-toplevel']);
  return normPath(out.trim());
}

export async function getGitDir(repo: string): Promise<string> {
  const paths = resolveRepoPaths(normPath(repo));
  if (paths) return paths.gitDir;
  const out = await git(repo, ['rev-parse', '--absolute-git-dir']);
  return normPath(out.trim());
}

export async function repoInfo(repoPath: string): Promise<RepoInfo> {
  return (await getSnapshot(repoPath)).repo;
}

export interface OpenRepoResult { repo: RepoInfo; status: WorktreeStatus }

async function resolveOpenTop(inputPath: unknown): Promise<string> {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') throw badRequest('请输入仓库路径');
  const p = normPath(inputPath.trim());
  if (!isDir(p)) throw badRequest(`目录不存在：${p}`);
  if (resolveRepoPaths(p)) return p;
  const r = await runGit(p, ['rev-parse', '--show-toplevel'], { silent: true });
  if (r.code !== 0) throw badRequest('该目录不是 Git 仓库（未找到 .git）', r.stderr.trim());
  const top = normPath(r.stdout.trim());
  if (!resolveRepoPaths(top)) throw badRequest('该目录不是 Git 仓库（未找到 .git）');
  return top;
}

/** 打开仓库并返回首屏快照（/api/repos/open 使用）。 */
export async function openRepoWithStatus(inputPath: unknown): Promise<OpenRepoResult> {
  const top = await resolveOpenTop(inputPath);
  rememberRepo(top);
  const status = await freshSnapshot(top);
  return { repo: status.repo, status };
}

export async function openRepo(inputPath: unknown): Promise<RepoInfo> {
  return (await openRepoWithStatus(inputPath)).repo;
}

export async function initRepo(input: { path?: string; bare?: boolean; initialBranch?: string }): Promise<RepoInfo> {
  if (typeof input.path !== 'string' || input.path.trim() === '') throw badRequest('请输入要初始化的目录路径');
  const p = normPath(input.path.trim());
  if (fs.existsSync(p) && fs.readdirSync(p).length > 0 && !fs.existsSync(path.join(p, '.git'))) {
    throw badRequest('目录非空且不是 Git 仓库，拒绝初始化以免覆盖已有文件');
  }
  await fsp.mkdir(p, { recursive: true });
  const args = ['init'];
  if (input.bare) args.push('--bare');
  if (input.initialBranch && input.initialBranch.trim()) args.push('-b', input.initialBranch.trim());
  args.push(p);
  const r = await runGit(p, args, { timeoutMs: 60_000 });
  if (r.code !== 0) throw new HttpError(422, r.stderr.trim() || '初始化仓库失败', { code: 'GIT_FAILED', detail: r.stderr, command: r.command });
  rememberRepo(p);
  return (await freshSnapshot(p)).repo;
}

export async function cloneRepo(input: { url?: string; path?: string; branch?: string }): Promise<RepoInfo> {
  const url = (input.url || '').trim();
  const destRaw = (input.path || '').trim();
  if (!url) throw badRequest('请输入仓库地址');
  if (url.startsWith('-')) throw badRequest('无效的仓库地址');
  if (!destRaw) throw badRequest('请输入克隆到的目录路径');
  const dest = normPath(destRaw);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) throw badRequest('目标目录已存在且非空');
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const args = ['clone'];
  if (input.branch && input.branch.trim()) args.push('--branch', input.branch.trim());
  args.push('--', url, dest);
  const r = await runGit(os.homedir(), args, { timeoutMs: 300_000 });
  if (r.code !== 0) throw new HttpError(422, r.stderr.trim().split(/\r?\n/)[0] || '克隆失败', { code: 'GIT_FAILED', detail: r.stderr, command: r.command });
  rememberRepo(dest);
  return (await freshSnapshot(dest)).repo;
}

async function dirIsRepo(dir: string): Promise<boolean> {
  try {
    await fsp.access(path.join(dir, '.git'));
    return true;
  } catch { return false; }
}

export async function fsList(inputPath: unknown): Promise<FsListResult> {
  let p: string;
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    p = os.homedir();
  } else {
    p = normPath(inputPath.trim());
  }
  if (!isDir(p)) throw badRequest(`目录不存在：${p}`);
  const entries = await fsp.readdir(p, { withFileTypes: true });
  const dirs: FsListResult['dirs'] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(p, e.name);
    dirs.push({ name: e.name, path: full, isRepo: await dirIsRepo(full) });
  }
  dirs.sort((a, b) => Number(b.isRepo) - Number(a.isRepo) || a.name.localeCompare(b.name, 'zh-CN'));
  const parent = path.dirname(p);
  return {
    path: p,
    parent: parent !== p ? parent : null,
    dirs: dirs.slice(0, 400),
    isRepo: await dirIsRepo(p),
  };
}

export function requireString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw badRequest(`缺少参数 ${field}`);
  return v.trim();
}

/** ref / 分支名等不得以 '-' 开头，防参数注入。 */
export function safeRef(v: unknown, field = 'ref'): string {
  const s = requireString(v, field);
  if (s.startsWith('-')) throw badRequest(`无效的 ${field}：${s}`);
  if (/[\0\n\r]/.test(s)) throw badRequest(`无效的 ${field}`);
  return s;
}
