import { badRequest, firstLine } from '../errors.ts';
import { runGit } from './exec.ts';
import { detectOperation, isDir, normPath, resolveRepoPaths } from './repo-paths.ts';
import { gitProxyEnv } from './proxy.ts';
import { githubAuthConfigEnv } from './github-auth.ts';

export interface RepoStatusEntry {
  path: string;
  ok: boolean;
  error?: string;
  isRepo: boolean;
  dirty: number;
  untracked: number;
  staged: number;
  unstaged: number;
  conflicted: number;
  ahead: number;
  behind: number;
  branch: string | null;
  upstream: string | null;
  operation: string | null;
  fetched?: boolean;
  fetchError?: string;
}

export interface RepoStatusesResult {
  checkedAt: number;
  statuses: RepoStatusEntry[];
}

export interface ParsedRepoStatus {
  dirty: number;
  untracked: number;
  staged: number;
  unstaged: number;
  conflicted: number;
  ahead: number;
  behind: number;
  branch: string | null;
  upstream: string | null;
}

/** 解析 git status --porcelain=v2 --branch --untracked-files=normal（非 -z）输出。 */
export function parseRepoStatus(output: string): ParsedRepoStatus {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  const dirtyPaths = new Set<string>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.head ')) {
        const v = line.slice('# branch.head '.length).trim();
        branch = v && v !== '(detached)' ? v : null;
      } else if (line.startsWith('# branch.upstream ')) {
        const v = line.slice('# branch.upstream '.length).trim();
        upstream = v || null;
      } else if (line.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(line.slice('# branch.ab '.length));
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      continue;
    }
    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const parts = line.split(' ');
      const xy = parts[1] || '..';
      const x = xy[0];
      const y = xy[1];
      const pathStart = line.startsWith('1 ') ? 8 : 9;
      const p = parts.slice(pathStart).join(' ');
      if (p) dirtyPaths.add(p);
      if (x !== '.') staged += 1;
      if (y !== '.') unstaged += 1;
      continue;
    }
    if (line.startsWith('u ')) {
      const parts = line.split(' ');
      const p = parts.slice(10).join(' ');
      if (p) dirtyPaths.add(p);
      conflicted += 1;
      continue;
    }
    if (line.startsWith('? ')) {
      const p = line.slice(2);
      if (p) dirtyPaths.add(p);
      untracked += 1;
    }
  }
  return { dirty: dirtyPaths.size, untracked, staged, unstaged, conflicted, ahead, behind, branch, upstream };
}

function baseEntry(rawPath: string): RepoStatusEntry {
  return {
    path: rawPath,
    ok: false,
    isRepo: false,
    dirty: 0,
    untracked: 0,
    staged: 0,
    unstaged: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
    branch: null,
    upstream: null,
    operation: null,
  };
}

async function statusOne(rawPath: string, doFetch: boolean): Promise<RepoStatusEntry> {
  const base = baseEntry(rawPath);
  if (rawPath.trim() === '') return { ...base, error: '路径不能为空' };
  const p = normPath(rawPath.trim());
  const resolved = resolveRepoPaths(p);
  if (!resolved) {
    return { ...base, error: isDir(p) ? '该目录不是 Git 仓库：' + p : '目录不存在：' + p };
  }
  const entry: RepoStatusEntry = { ...base, isRepo: true };
  try {
    if (doFetch) {
      const f = await runGit(resolved.top, ['fetch', '--all', '--prune'], {
        timeoutMs: 8_000,
        silent: true,
        env: { GIT_TERMINAL_PROMPT: '0', ...gitProxyEnv(), ...githubAuthConfigEnv() },
      });
      if (f.code === 0) {
        entry.fetched = true;
      } else {
        entry.fetched = false;
        entry.fetchError = firstLine(f.stderr || f.stdout || 'fetch 失败（退出码 ' + f.code + '）') || 'fetch 失败';
      }
    }
    const r = await runGit(
      resolved.top,
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
      { silent: true, timeoutMs: 30_000 },
    );
    if (r.code !== 0) {
      return { ...entry, ok: false, error: firstLine(r.stderr || r.stdout || '读取仓库状态失败') || '读取仓库状态失败' };
    }
    const parsed = parseRepoStatus(r.stdout);
    const op = await detectOperation(resolved.gitDir);
    return {
      ...entry,
      ok: true,
      dirty: parsed.dirty,
      untracked: parsed.untracked,
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      conflicted: parsed.conflicted,
      ahead: parsed.ahead,
      behind: parsed.behind,
      branch: parsed.branch,
      upstream: parsed.upstream,
      operation: op ? op.type : null,
    };
  } catch (err) {
    return { ...entry, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function getRepoStatuses(input: unknown): Promise<RepoStatusesResult> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('请求体必须是对象');
  const obj = input as Record<string, unknown>;
  const paths = obj.paths;
  if (!Array.isArray(paths)) throw badRequest('paths 必须是数组');
  if (paths.length > 100) throw badRequest('paths 最多 100 项');
  for (let i = 0; i < paths.length; i++) {
    if (typeof paths[i] !== 'string') throw badRequest('paths[' + i + '] 必须是字符串');
  }
  if (obj.fetch !== undefined && typeof obj.fetch !== 'boolean') throw badRequest('fetch 必须是布尔值');
  const doFetch = obj.fetch === true;
  const list = paths as string[];
  const checkedAt = Date.now();
  const statuses = await mapLimit(list, doFetch ? 8 : 4, (p) => statusOne(p, doFetch));
  return { checkedAt, statuses };
}
