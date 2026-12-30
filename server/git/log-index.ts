import { runGit } from './exec.ts';
import { normPath } from './repo-paths.ts';
import { cachedLoad, cacheKey, peekCache } from './read-cache.ts';
import { repoStateSignature } from './session.ts';
import { parseRefs } from './history.ts';
import { normalizeRelPath } from './worktree.ts';
import { HttpError, firstLine } from '../errors.ts';
import type { CommitSummary, LogResult } from '../../shared/types.ts';

export interface IndexedCommit extends CommitSummary {
  body: string;
  files: string[];
}
export interface LogIndex {
  entries: IndexedCommit[];
  headSha: string | null;
  builtAt: number;
}

const INDEX_FORMAT = '%x1e%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%D%x00%b%x00%x1d';

export function logIndexKey(repo: string): string {
  return cacheKey(['log-index', normPath(repo), repoStateSignature(repo)]);
}

/** 已热的全量历史索引；未构建返回 undefined（不触发构建）。 */
export function peekLogIndex(repo: string): LogIndex | undefined {
  return peekCache<LogIndex>(logIndexKey(repo));
}

function parseIndex(stdout: string, headSha: string | null): LogIndex {
  const entries: IndexedCommit[] = [];
  for (const raw of stdout.split('\x1e')) {
    if (!raw.trim()) continue;
    const f = raw.split('\x00');
    if (f.length < 9) continue;
    const sha = f[0].trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    const tail = f[8].replace(/^\x1d/, '');
    const files = tail.split('\n').map((s) => s.trim()).filter(Boolean);
    entries.push({
      sha, shortSha: sha.slice(0, 7),
      parents: f[1].split(/\s+/).filter(Boolean),
      author: { name: f[2], email: f[3] },
      date: f[4], subject: f[5], refs: parseRefs(f[6]),
      body: f[7].replace(/\s+$/, ''),
      files,
    });
  }
  return { entries, headSha, builtAt: Date.now() };
}

/** 懒建全量历史索引：一次 `git log --all --name-only`，之后搜索/作者/路径过滤全部 0 spawn。 */
export async function getLogIndex(repo: string): Promise<LogIndex> {
  const key = logIndexKey(repo);
  return cachedLoad(key, async () => {
    const args = ['log', '--date-order', '--no-color', '--decorate=full', '--name-only', '--exclude=refs/stash', '--all', `--format=${INDEX_FORMAT}`];
    const r = await runGit(repo, args);
    if (r.code !== 0) {
      if (/does not have any commits/i.test(r.stderr)) return { entries: [], headSha: null, builtAt: Date.now() } as LogIndex;
      throw new HttpError(422, firstLine(r.stderr) || '读取提交历史失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
    }
    const headOut = await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true });
    const headSha = headOut.code === 0 ? headOut.stdout.trim() : null;
    return parseIndex(r.stdout, headSha);
  });
}

export interface LogQuery { limit?: number; skip?: number; ref?: string; search?: string; author?: string; path?: string; follow?: boolean; before?: string }

/** 在内存索引中执行过滤 + 游标分页。 */
export function queryLogIndex(index: LogIndex, q: LogQuery): LogResult {
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
  const skip = Math.max(Number(q.skip) || 0, 0);
  const search = q.search && q.search.trim() ? q.search.trim().toLowerCase() : null;
  const author = q.author && q.author.trim() ? q.author.trim().toLowerCase() : null;
  const path = q.path && q.path.trim() ? normalizeRelPath(q.path) : null;
  const filtered = index.entries.filter((c) => {
    if (search && !(c.subject + '\n' + c.body).toLowerCase().includes(search)) return false;
    if (author && !(`${c.author.name} <${c.author.email}>`.toLowerCase().includes(author))) return false;
    if (path) {
      const p = path.replace(/\/$/, '');
      if (!c.files.some((f) => f === p || f.startsWith(p + '/'))) return false;
    }
    return true;
  });
  const before = typeof q.before === 'string' && /^[0-9a-fA-F]{7,64}$/.test(q.before.trim()) ? q.before.trim() : null;
  let start = skip;
  if (before) {
    const idx = filtered.findIndex((c) => c.sha === before);
    start = idx >= 0 ? idx + 1 : 0;
  }
  const page = filtered.slice(start, start + limit);
  const hasMore = start + limit < filtered.length;
  const commits: CommitSummary[] = page.map(({ body: _b, files: _f, ...rest }) => rest);
  return { commits, hasMore, headSha: index.headSha, nextCursor: hasMore ? commits[commits.length - 1].sha : null };
}
