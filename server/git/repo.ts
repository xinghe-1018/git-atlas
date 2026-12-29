import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, runGit } from './exec.ts';
import { HttpError, badRequest, notFound } from '../errors.ts';
import type { FsListResult, OperationState, RecentRepo, RemoteInfo, RepoInfo } from '../../shared/types.ts';

const STATE_DIR = process.env.GIT_ATLAS_HOME || path.join(os.homedir(), '.git-atlas');
const REGISTRY_FILE = path.join(STATE_DIR, 'repos.json');

export function normPath(p: string): string {
  return path.resolve(p);
}

export function samePath(a: string, b: string): boolean {
  const x = normPath(a);
  const y = normPath(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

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

/** 校验并返回仓库根目录（绝对路径）。只允许已登记的仓库。 */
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
  // 校验它确实是一个 git 仓库（工作树根）
  const r = await runGit(p, ['rev-parse', '--show-toplevel'], { silent: true });
  if (r.code !== 0) {
    throw badRequest(`不是有效的 Git 仓库：${p}`, r.stderr.trim());
  }
  return p;
}

export async function getTopLevel(p: string): Promise<string> {
  const out = await git(p, ['rev-parse', '--show-toplevel']);
  return normPath(out.trim());
}

export async function getGitDir(repo: string): Promise<string> {
  const out = await git(repo, ['rev-parse', '--absolute-git-dir']);
  return normPath(out.trim());
}

async function exists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}

export async function detectOperation(gitDir: string): Promise<OperationState | null> {
  if (await exists(path.join(gitDir, 'rebase-merge'))) {
    const interactive = await exists(path.join(gitDir, 'rebase-merge', 'interactive'));
    let step: number | undefined;
    let total: number | undefined;
    try {
      const msgnum = (await fsp.readFile(path.join(gitDir, 'rebase-merge', 'msgnum'), 'utf8')).trim();
      const end = (await fsp.readFile(path.join(gitDir, 'rebase-merge', 'end'), 'utf8')).trim();
      if (msgnum) step = Number(msgnum);
      if (end) total = Number(end);
    } catch { /* ignore */ }
    return { type: 'rebase', label: interactive ? '交互式变基进行中' : '变基进行中', step, total };
  }
  if (await exists(path.join(gitDir, 'rebase-apply'))) {
    const applying = await exists(path.join(gitDir, 'rebase-apply', 'applying'));
    return { type: applying ? 'am' : 'rebase', label: applying ? 'git am 应用补丁中' : '变基进行中' };
  }
  if (await exists(path.join(gitDir, 'MERGE_HEAD'))) {
    return { type: 'merge', label: '合并冲突待解决' };
  }
  if (await exists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return { type: 'cherry-pick', label: '挑拣提交待解决' };
  }
  if (await exists(path.join(gitDir, 'REVERT_HEAD'))) {
    return { type: 'revert', label: '回退提交待解决' };
  }
  return null;
}

async function parseRemotes(repo: string): Promise<RemoteInfo[]> {
  const r = await runGit(repo, ['remote', '-v'], { silent: true });
  if (r.code !== 0) return [];
  const map = new Map<string, RemoteInfo>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^(\S+)\t(.+?) \((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url, kind] = m;
    let info = map.get(name);
    if (!info) { info = { name, fetchUrl: '', pushUrl: '' }; map.set(name, info); }
    if (kind === 'fetch') info.fetchUrl = url; else info.pushUrl = url;
  }
  return [...map.values()];
}

async function optionalOutput(repo: string, args: string[]): Promise<string | null> {
  const r = await runGit(repo, args, { silent: true });
  if (r.code !== 0) return null;
  const t = r.stdout.trim();
  return t === '' ? null : t;
}

export async function repoInfo(repoPath: string): Promise<RepoInfo> {
  const repo = normPath(repoPath);
  const [topOut, gitDirOut] = await Promise.all([
    git(repo, ['rev-parse', '--show-toplevel']),
    git(repo, ['rev-parse', '--absolute-git-dir']),
  ]);
  const top = normPath(topOut.trim());
  const gitDir = normPath(gitDirOut.trim());

  const branchRaw = await optionalOutput(top, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const headSha = await optionalOutput(top, ['rev-parse', '--verify', '-q', 'HEAD']);
  const detached = branchRaw === null && headSha !== null;
  const branch = branchRaw ?? null;

  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  if (branch) {
    upstream = await optionalOutput(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (upstream) {
      const counts = await optionalOutput(top, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
      if (counts) {
        const [a, b] = counts.split(/\s+/).map(Number);
        ahead = Number.isFinite(a) ? a : 0;
        behind = Number.isFinite(b) ? b : 0;
      }
    }
  }

  const [remotes, userName, userEmail, operation, stashOut, branchesOut, tagsOut, lastOut] = await Promise.all([
    parseRemotes(top),
    optionalOutput(top, ['config', '--get', 'user.name']),
    optionalOutput(top, ['config', '--get', 'user.email']),
    detectOperation(gitDir),
    optionalOutput(top, ['stash', 'list', '--format=%gd']),
    optionalOutput(top, ['for-each-ref', '--format=%(refname)', 'refs/heads']),
    optionalOutput(top, ['for-each-ref', '--format=%(refname)', 'refs/tags']),
    optionalOutput(top, ['log', '-1', '--format=%H%x00%s%x00%cI%x00%an']),
  ]);

  let lastCommit: RepoInfo['lastCommit'] = null;
  if (lastOut) {
    const [sha, subject, date, author] = lastOut.split('\0');
    if (sha) lastCommit = { sha, subject: subject || '', date: date || '', author: author || '' };
  }
  const bisectActive = await exists(path.join(gitDir, 'BISECT_LOG'));

  return {
    path: top,
    name: path.basename(top),
    gitDir,
    branch,
    detached,
    headSha,
    isEmpty: headSha === null,
    upstream,
    ahead,
    behind,
    remotes,
    user: { name: userName || '', email: userEmail || '' },
    operation,
    bisectActive,
    stashCount: stashOut ? stashOut.split(/\r?\n/).filter(Boolean).length : 0,
    branchCount: branchesOut ? branchesOut.split(/\r?\n/).filter(Boolean).length : 0,
    tagCount: tagsOut ? tagsOut.split(/\r?\n/).filter(Boolean).length : 0,
    lastCommit,
  };
}

export async function openRepo(inputPath: unknown): Promise<RepoInfo> {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') throw badRequest('请输入仓库路径');
  const p = normPath(inputPath.trim());
  if (!isDir(p)) throw badRequest(`目录不存在：${p}`);
  const r = await runGit(p, ['rev-parse', '--show-toplevel'], { silent: true });
  if (r.code !== 0) throw badRequest('该目录不是 Git 仓库（未找到 .git）', r.stderr.trim());
  const top = normPath(r.stdout.trim());
  rememberRepo(top);
  return repoInfo(top);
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
  return repoInfo(p);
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
  return repoInfo(dest);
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

export { exists as pathExists, isDir };
