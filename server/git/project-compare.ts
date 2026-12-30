import { runGit } from './exec.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { repoInfo, safeRef } from './repo.ts';
import { listRemotes, fetchRemote } from './ops.ts';
import { compareRefs, type CompareFileEntry } from './compare.ts';
import { LOG_FORMAT, parseLogRecords } from './history.ts';
import { withRepoLock } from './save-pipeline.ts';
import type { CommitSummary, RemoteInfo } from '../../shared/types.ts';

export interface ProjectCompareCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: { name: string; email: string };
  date: string;
}

export interface ProjectCompareSide {
  ref: string;
  sha: string;
  branch: string;
  detached?: boolean;
  commit: ProjectCompareCommit | null;
}

export interface ProjectCompareResult {
  repo: string;
  local: ProjectCompareSide;
  cloud: ProjectCompareSide & { remote: string };
  remotes: RemoteInfo[];
  branches: string[];
  ahead: CommitSummary[];
  behind: CommitSummary[];
  files: CompareFileEntry[];
  patch: string;
  binary: boolean;
  stats: { files: number; additions: number; deletions: number; ahead: number; behind: number };
  fetched: boolean;
  fetchError: string | null;
  checkedAt: string;
}

const MAX_LIST = 200;

function optionalString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

function parseFetchFlag(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return true;
}

async function commitMeta(repo: string, sha: string): Promise<ProjectCompareCommit | null> {
  const r = await runGit(repo, ['show', '-s', '--no-color', '--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%aI', sha], { silent: true });
  if (r.code !== 0) return null;
  const f = r.stdout.replace(/\r?\n$/, '').split('\0');
  if (f.length < 6 || !f[0]) return null;
  return {
    sha: f[0],
    shortSha: f[1],
    subject: f[2],
    author: { name: f[3], email: f[4] },
    date: f[5],
  };
}

async function listRemoteBranches(repo: string, remote: string): Promise<string[]> {
  const r = await runGit(repo, ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${remote}`], { silent: true });
  if (r.code !== 0) return [];
  const prefix = remote + '/';
  return r.stdout.split(/\r?\n/).map((s) => s.trim())
    .filter((s) => s.startsWith(prefix) && s.length > prefix.length && !s.endsWith('/HEAD'))
    .map((s) => s.slice(prefix.length));
}

async function remoteHeadBranch(repo: string, remote: string, branches: string[]): Promise<string | null> {
  const sym = await runGit(repo, ['symbolic-ref', '--short', '-q', `refs/remotes/${remote}/HEAD`], { silent: true });
  if (sym.code === 0) {
    const raw = sym.stdout.trim();
    const prefix = remote + '/';
    if (raw.startsWith(prefix)) {
      const b = raw.slice(prefix.length);
      if (branches.includes(b)) return b;
    }
  }
  return null;
}

export async function projectCompare(repo: string, input: { remote?: unknown; branch?: unknown; fetch?: unknown }): Promise<ProjectCompareResult> {
  const { remotes } = await listRemotes(repo);
  if (remotes.length === 0) {
    throw new HttpError(400, '这个项目还没有连接云端', { code: 'NO_REMOTE' });
  }
  const info = await repoInfo(repo);
  if (info.isEmpty || !info.headSha) {
    throw new HttpError(422, '本地还没有保存，暂时无法对比。', { code: 'LOCAL_EMPTY' });
  }

  const upstreamRemote = info.upstream ? info.upstream.split('/')[0] : null;
  let remote = optionalString(input.remote);
  if (remote) {
    if (!remotes.some((r) => r.name === remote)) throw badRequest(`未知的远端：${remote}`);
    remote = safeRef(remote, 'remote');
  } else if (upstreamRemote && remotes.some((r) => r.name === upstreamRemote)) {
    remote = upstreamRemote;
  } else {
    remote = remotes.find((r) => r.name === 'origin')?.name ?? remotes[0].name;
  }

  let fetched = false;
  let fetchError: string | null = null;
  if (parseFetchFlag(input.fetch)) {
    try {
      await withRepoLock(repo, () => fetchRemote(repo, { remote, prune: false }));
      fetched = true;
    } catch (e) {
      fetchError = e instanceof HttpError ? (e.message || firstLine(e.detail || '') || '无法连接云端') : '无法连接云端';
    }
  }

  const branches = await listRemoteBranches(repo, remote);
  let branch = optionalString(input.branch);
  if (branch) {
    branch = safeRef(branch, 'branch');
    if (!branches.includes(branch)) {
      throw new HttpError(422, `云端 ${remote} 没有分支 ${branch}`, { code: 'REMOTE_BRANCH_NOT_FOUND' });
    }
  } else {
    const upstreamBranch = info.upstream && upstreamRemote === remote && info.upstream.includes('/')
      ? info.upstream.slice(info.upstream.indexOf('/') + 1)
      : null;
    branch = (await remoteHeadBranch(repo, remote, branches))
      ?? (upstreamBranch && branches.includes(upstreamBranch) ? upstreamBranch : null)
      ?? (info.branch && branches.includes(info.branch) ? info.branch : null)
      ?? (['main', 'master'].find((b) => branches.includes(b)) ?? branches[0] ?? null);
  }
  if (!branch) {
    throw new HttpError(422, `云端 ${remote} 还没有可对比的分支`, { code: 'REMOTE_BRANCH_NOT_FOUND' });
  }

  const cloudRef = `refs/remotes/${remote}/${branch}`;
  const cloudRev = await runGit(repo, ['rev-parse', '--verify', '-q', `${cloudRef}^{commit}`], { silent: true });
  const cloudSha = cloudRev.stdout.trim();
  if (cloudRev.code !== 0 || !cloudSha) {
    throw new HttpError(422, `找不到云端分支 ${remote}/${branch}`, { code: 'REMOTE_BRANCH_NOT_FOUND' });
  }

  const [cmp, behindRes, behindCountRes, localCommit, cloudCommit] = await Promise.all([
    compareRefs(repo, { base: cloudSha, head: info.headSha, mode: 'commit' }),
    runGit(repo, ['log', '--date-order', '--no-color', `--max-count=${MAX_LIST}`, LOG_FORMAT, `${info.headSha}..${cloudSha}`]),
    runGit(repo, ['rev-list', '--count', `${info.headSha}..${cloudSha}`], { silent: true }),
    commitMeta(repo, info.headSha),
    commitMeta(repo, cloudSha),
  ]);
  if (behindRes.code !== 0) {
    throw new HttpError(422, firstLine(behindRes.stderr) || '读取云端提交失败', { code: 'GIT_FAILED', detail: behindRes.stderr.trim(), command: behindRes.command });
  }
  const behind = parseLogRecords(behindRes.stdout).slice(0, MAX_LIST);
  const behindTotal = behindCountRes.code === 0 ? (Number(behindCountRes.stdout.trim()) || behind.length) : behind.length;
  const aheadTotal = cmp.stats.commits;
  const additions = cmp.files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = cmp.files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    repo,
    local: {
      ref: info.detached ? 'HEAD' : (info.branch || 'HEAD'),
      sha: info.headSha,
      branch: info.branch || 'HEAD',
      ...(info.detached ? { detached: true } : {}),
      commit: localCommit,
    },
    cloud: { remote, branch, ref: `${remote}/${branch}`, sha: cloudSha, commit: cloudCommit },
    remotes,
    branches,
    ahead: cmp.commits,
    behind,
    files: cmp.files,
    patch: cmp.patch,
    binary: cmp.binary,
    stats: { files: cmp.files.length, additions, deletions, ahead: aheadTotal, behind: behindTotal },
    fetched,
    fetchError,
    checkedAt: new Date().toISOString(),
  };
}
