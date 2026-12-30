import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runGit } from './exec.ts';
import {
  normPath, normKey, resolveRepoPaths, detectOperation, isDir, fileExistsSync,
  type RepoPaths,
} from './repo-paths.ts';
import { repoVersion } from './repo-version.ts';
import { actorState, invalidateActor } from './actor.ts';
import { rawStatus, type ParsedStatus } from './status.ts';
import { badRequest } from '../errors.ts';
import type { OperationState, RemoteInfo, RepoInfo, WorktreeStatus } from '../../shared/types.ts';

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 轮询快照缓存窗口：窗口内的重复 snapshot 请求不再启动 git。手动刷新可传 fresh 绕过。 */
const SNAPSHOT_TTL_MS = envInt('GIT_ATLAS_SNAPSHOT_TTL_MS', 400);
/** 元数据（配置/引用/最近提交）缓存窗口；版本号或仓库状态签名变化时立即失效。 */
const META_TTL_MS = envInt('GIT_ATLAS_META_TTL_MS', 3000);

interface Meta {
  remotes: RemoteInfo[];
  user: { name: string; email: string };
  operation: OperationState | null;
  bisectActive: boolean;
  stashCount: number;
  branchCount: number;
  tagCount: number;
  branchNames: string[];
  tagNames: string[];
  lastCommit: RepoInfo['lastCommit'];
}

interface Session {
  paths: RepoPaths;
  sig: string;
  meta: { at: number; version: number; value: Meta } | null;
  snap: { at: number; version: number; value: WorktreeStatus } | null;
  pending: Promise<WorktreeStatus> | null;
}

const sessions = new Map<string, Session>();
const MAX_SESSIONS = 100;

/** 不启动 git 的仓库状态签名：捕获外部 git 命令（不经 runGit）对 HEAD/index/引用的修改。 */
function stateSignature(paths: RepoPaths): string {
  const watch = [
    paths.gitDir,
    paths.commonDir,
    path.join(paths.gitDir, 'HEAD'),
    path.join(paths.gitDir, 'index'),
    path.join(paths.commonDir, 'packed-refs'),
    path.join(paths.gitDir, 'MERGE_HEAD'),
    path.join(paths.gitDir, 'CHERRY_PICK_HEAD'),
    path.join(paths.gitDir, 'REVERT_HEAD'),
    path.join(paths.gitDir, 'rebase-merge'),
    path.join(paths.gitDir, 'rebase-apply'),
    path.join(paths.gitDir, 'BISECT_LOG'),
    path.join(paths.commonDir, 'refs', 'heads'),
    path.join(paths.commonDir, 'refs', 'tags'),
    path.join(paths.commonDir, 'refs', 'remotes'),
    path.join(paths.commonDir, 'logs', 'refs', 'stash'),
    path.join(paths.commonDir, 'logs', 'refs', 'heads'),
  ];
  const parts: string[] = [];
  for (const p of watch) {
    try {
      const st = fs.statSync(p);
      parts.push(st.mtimeMs + ':' + st.size);
    } catch {
      parts.push('-');
    }
  }
  return parts.join('|');
}

/** 供只读缓存做 key：仓库引用状态签名（不含工作树内容）。 */
export function repoStateSignature(repo: string): string {
  try {
    const p = resolveRepoPaths(repo);
    return p ? stateSignature(p) : 'unresolved';
  } catch {
    return 'unresolved';
  }
}

async function resolveSession(repo: string): Promise<Session> {
  const p = normPath(repo);
  const key = normKey(p);
  let s = sessions.get(key);
  if (s && isDir(s.paths.top) && fileExistsSync(path.join(s.paths.top, '.git'))) {
    const sig = stateSignature(s.paths);
    if (sig !== s.sig) {
      s.sig = sig; s.meta = null; s.snap = null;
      // 外部 git 命令（不经 runGit）改动 HEAD/index/引用/操作态：递增对应分区版本。
      invalidateActor(p, ['status', 'refs', 'ops', 'logHead', 'meta']);
    }
    return s;
  }
  let paths = resolveRepoPaths(p);
  if (!paths) {
    // 兼容把子目录当作 repo 传入：仅此路径退回 git 解析一次
    const topRes = await runGit(p, ['rev-parse', '--show-toplevel'], { silent: true });
    if (topRes.code === 0 && topRes.stdout.trim()) {
      const top = normPath(topRes.stdout.trim());
      paths = resolveRepoPaths(top);
      if (paths) {
        s = { paths, sig: stateSignature(paths), meta: null, snap: null, pending: null };
        sessions.set(normKey(top), s);
        sessions.set(key, s);
        return s;
      }
    }
    throw badRequest(`不是有效的 Git 仓库：${p}`, topRes.stderr.trim());
  }
  s = { paths, sig: stateSignature(paths), meta: null, snap: null, pending: null };
  if (sessions.size >= MAX_SESSIONS) {
    const first = sessions.keys().next().value;
    if (first !== undefined) sessions.delete(first);
  }
  sessions.set(key, s);
  return s;
}

/** 解析 git config --null --list 的输出（每条 key\nvalue\0）。 */
function parseConfig(out: string): { remotes: RemoteInfo[]; user: { name: string; email: string } } {
  const map = new Map<string, RemoteInfo>();
  let name = '';
  let email = '';
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const nl = rec.indexOf('\n');
    const key = nl === -1 ? rec : rec.slice(0, nl);
    const val = nl === -1 ? '' : rec.slice(nl + 1);
    if (key === 'user.name') { name = val; continue; }
    if (key === 'user.email') { email = val; continue; }
    const m = /^remote\.(.+)\.(url|pushurl)$/.exec(key);
    if (!m) continue;
    const [, remoteName, kind] = m;
    let info = map.get(remoteName);
    if (!info) { info = { name: remoteName, fetchUrl: '', pushUrl: '' }; map.set(remoteName, info); }
    if (kind === 'url') { info.fetchUrl = val; info.pushUrl = val; }
    else info.pushUrl = val;
  }
  return { remotes: [...map.values()], user: { name, email } };
}

async function loadMeta(session: Session, version: number, force: boolean): Promise<Meta> {
  const now = Date.now();
  const cached = session.meta;
  if (!force && cached && cached.version === version && now - cached.at < META_TTL_MS) {
    // 滑动过期：每次复用都续期，使 fresh=1 的连续刷新只重跑 status，元数据按最后一次访问计 TTL。
    cached.at = now;
    return cached.value;
  }
  const top = session.paths.top;
  const [configRes, refsRes, lastRes, operation] = await Promise.all([
    runGit(top, ['config', '--null', '--list'], { silent: true }),
    runGit(top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/stash'], { silent: true }),
    runGit(top, ['log', '-1', '--format=%H%x00%s%x00%cI%x00%an'], { silent: true }),
    detectOperation(session.paths.gitDir),
  ]);
  const cfg = parseConfig(configRes.code === 0 ? configRes.stdout : '');
  let branchCount = 0;
  let tagCount = 0;
  const branchNames: string[] = [];
  const tagNames: string[] = [];
  let stashRef = false;
  if (refsRes.code === 0) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref) continue;
      if (ref.startsWith('refs/heads/')) { branchCount += 1; branchNames.push(ref.slice('refs/heads/'.length)); }
      else if (ref.startsWith('refs/tags/')) { tagCount += 1; tagNames.push(ref.slice('refs/tags/'.length)); }
      else if (ref === 'refs/stash') stashRef = true;
    }
  }
  let stashCount = 0;
  if (stashRef) {
    try {
      stashCount = fs.readFileSync(path.join(session.paths.commonDir, 'logs', 'refs', 'stash'), 'utf8')
        .split(/\r?\n/).filter(Boolean).length;
    } catch { stashCount = 1; }
  }
  let lastCommit: RepoInfo['lastCommit'] = null;
  if (lastRes.code === 0 && lastRes.stdout.trim()) {
    const f = lastRes.stdout.replace(/\r?\n$/, '').split('\0');
    if (f[0]) lastCommit = { sha: f[0], subject: f[1] || '', date: f[2] || '', author: f[3] || '' };
  }
  const value: Meta = {
    ...cfg,
    operation,
    bisectActive: fileExistsSync(path.join(session.paths.gitDir, 'BISECT_LOG')),
    stashCount,
    branchCount,
    tagCount,
    branchNames,
    tagNames,
    lastCommit,
  };
  session.meta = { at: now, version, value };
  return value;
}

function buildInfo(paths: RepoPaths, branch: ParsedStatus['branch'], meta: Meta): RepoInfo {
  const oid = branch.oid ?? '';
  const headSha = oid && oid !== '(initial)' ? oid : null;
  const head = branch.head ?? '';
  const branchName = head && head !== '(detached)' ? head : null;
  return {
    path: paths.top,
    name: path.basename(paths.top),
    gitDir: paths.gitDir,
    branch: branchName,
    detached: branchName === null && headSha !== null,
    headSha,
    isEmpty: headSha === null,
    upstream: branchName ? (branch.upstream ?? null) : null,
    ahead: branchName ? (branch.ahead ?? 0) : 0,
    behind: branchName ? (branch.behind ?? 0) : 0,
    remotes: meta.remotes,
    user: meta.user,
    operation: meta.operation,
    bisectActive: meta.bisectActive,
    stashCount: meta.stashCount,
    branchCount: meta.branchCount,
    tagCount: meta.tagCount,
    branchNames: meta.branchNames,
    tagNames: meta.tagNames,
    lastCommit: meta.lastCommit,
  };
}

export interface SnapshotOptions {
  /** 跳过快照 TTL 缓存（工作树状态重新执行 git status） */
  freshStatus?: boolean;
  /** 同时强制重算元数据（配置/引用/最近提交） */
  freshMeta?: boolean;
}

/**
 * 单一仓库快照：一次 status + 缓存/并行的元数据。
 * - 版本号变化（经 GitAtlas 执行的写操作）或仓库状态签名变化（外部 git 写操作）立即失效；
 * - freshStatus=false 时命中 SNAPSHOT_TTL_MS 窗口则 0 git 进程（轮询/重复读取）；
 * - freshStatus=true 时只重跑 status（1 git），元数据仍可复用缓存。
 */
export async function getSnapshot(repo: string, opts: SnapshotOptions = {}): Promise<WorktreeStatus> {
  const session = await resolveSession(repo);
  const top = session.paths.top;
  const version = repoVersion(top);
  const now = Date.now();
  const forceStatus = Boolean(opts.freshStatus || opts.freshMeta);
  if (!forceStatus && session.snap && session.snap.version === version && now - session.snap.at < SNAPSHOT_TTL_MS) {
    return session.snap.value;
  }
  if (!forceStatus && session.pending) return session.pending;

  const build = async (): Promise<WorktreeStatus> => {
    const [parsed, meta] = await Promise.all([
      rawStatus(top, { silent: true }),
      loadMeta(session, version, Boolean(opts.freshMeta)),
    ]);
    const info = buildInfo(session.paths, parsed.branch, meta);
    const files = parsed.files;
    const counts = {
      staged: files.filter((f) => f.staged).length,
      unstaged: files.filter((f) => f.unstaged).length,
      untracked: files.filter((f) => f.untracked).length,
      conflicted: files.filter((f) => f.conflicted).length,
      total: files.length,
    };
    const clean = files.length === 0;
    const revision = createHash('sha1').update(JSON.stringify({ info, files, counts, clean })).digest('hex');
    const value: WorktreeStatus = { repo: info, files, counts, clean, revision };
    session.snap = { at: Date.now(), version, value };
    const actor = actorState(top);
    return { ...value, actorVersion: actor.version, partitions: actor.partitions };
  };

  if (!forceStatus) {
    const p = build().finally(() => { if (session.pending === p) session.pending = null; });
    session.pending = p;
    return p;
  }
  return build();
}

/** 供 open/init/clone 后立即取全新快照。 */
export async function freshSnapshot(repo: string): Promise<WorktreeStatus> {
  return getSnapshot(repo, { freshStatus: true, freshMeta: true });
}

/** 显式失效快照/元数据缓存（用于不经过 runGit 写命令判定的配置变更，如 user.name/user.email）。 */
export function invalidateSessionCache(repo?: string): void {
  if (repo === undefined) {
    for (const s of sessions.values()) { s.meta = null; s.snap = null; }
    return;
  }
  const s = sessions.get(normKey(repo));
  if (s) { s.meta = null; s.snap = null; }
}
