import type {
  RepoInfo, RecentRepo, FsListResult, OpResult, WorktreeStatus, DiffResult, LogResult, CommitDetail,
  BranchesResult, RemoteInfo, TagInfo, StashEntry, ReflogEntry, ConflictFile, ConflictFileContent,
  OperationState, RebasePlanCommit, RebaseStep, WorktreeInfo, SubmoduleInfo, BisectState, CleanPreview,
  JournalEntry, JournalSummaryEntry, BlameLine, CreateBranchInput, MergeInput, PullInput, PushInput, StashPushInput,
  ResolveConflictInput, ResetInput,
  ReposResponse, RepoCatalogView, PinResult, UnpinResult, ScanState, ScanInput, ScanRootsResult,
  GithubStatus, GithubReposResult, GithubImportInput,
  RepoInsights,
  SaveInput, SaveResult, UndoSaveInput, UndoSaveResult,
} from '@shared/types';

export class ApiError extends Error {
  status: number;
  detail?: string;
  command?: string;
  code?: string;
  scanId?: string;
  step?: string;
  staged?: boolean;
  reason?: string;
  /** 服务端错误附带的其他结构化字段（例如 scanId / step / staged / reason），原样保留给 UI 判定。 */
  [key: string]: unknown;
  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined) (this as Record<string, unknown>)[key] = value;
      }
    }
  }
}

type QueryValue = string | number | boolean | undefined | null;

function qs(params: Record<string, QueryValue>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? '?' + s : '';
}

function abortedError(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw abortedError();
    throw new ApiError(0, '无法连接到 GitAtlas 服务，请确认后端已启动（默认 127.0.0.1:3210）');
  }
  if (!res.ok) {
    let data: any = null;
    try { data = await res.json(); } catch { /* ignore */ }
    const msg = (data && typeof data.error === 'string' && data.error) || ('请求失败（HTTP ' + res.status + '）');
    const extra: Record<string, unknown> = {};
    if (data && typeof data === 'object') {
      for (const key of ['detail', 'command', 'code', 'scanId', 'step', 'staged', 'reason']) {
        if ((data as Record<string, unknown>)[key] !== undefined) extra[key] = (data as Record<string, unknown>)[key];
      }
    }
    throw new ApiError(res.status, msg, extra);
  }
  return (await res.json()) as T;
}

function get<T>(url: string, params?: Record<string, QueryValue>, signal?: AbortSignal): Promise<T> {
  return request<T>('GET', url + (params ? qs(params) : ''), undefined, signal);
}
function post<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>('POST', url, body ?? {}, signal);
}
function del<T>(url: string, signal?: AbortSignal): Promise<T> {
  return request<T>('DELETE', url, undefined, signal);
}

export interface ActionParamDef {
  name: string;
  type?: string;
  required?: boolean;
  label?: string;
  description?: string;
  default?: unknown;
}

export interface ActionDef {
  id: string;
  area: string;
  title: string;
  description?: string;
  risk?: string;
  undoable?: boolean;
  params?: ActionParamDef[];
}

export interface ActionListResult {
  actions: ActionDef[];
}

// ---- 2026-12 用户友好功能：前后端契约（server/routes/{core,ops,repos}.ts） ----
export interface CompareRef { ref: string; sha: string }
export interface CompareFileEntry {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}
export interface CompareResult {
  base: CompareRef;
  head: CompareRef;
  mergeBase: string | null;
  mode: 'branch' | 'commit';
  files: CompareFileEntry[];
  patch: string;
  binary: boolean;
  stats: { files: number; additions: number; deletions: number; commits: number };
  commits: import('@shared/types').CommitSummary[];
}
export interface CompareFileResult {
  path: string;
  oldPath?: string;
  status: string;
  unified: string;
  binary: boolean;
  additions: number;
  deletions: number;
}
export interface ProjectCompareCommit { sha: string; shortSha: string; subject: string; author: { name: string; email: string }; date: string }
export interface ProjectCompareSide { ref: string; sha: string; branch: string; detached?: boolean; commit: ProjectCompareCommit | null }
export interface ProjectCompareResult {
  repo: string;
  local: ProjectCompareSide;
  cloud: ProjectCompareSide & { remote: string };
  remotes: RemoteInfo[];
  branches: string[];
  ahead: import('@shared/types').CommitSummary[];
  behind: import('@shared/types').CommitSummary[];
  files: CompareFileEntry[];
  patch: string;
  binary: boolean;
  stats: { files: number; additions: number; deletions: number; ahead: number; behind: number };
  fetched: boolean;
  fetchError: string | null;
  checkedAt: string;
}
export interface GrepMatch { path: string; line: number; text: string }
export interface GrepResult { query: string; ref: string | null; matches: GrepMatch[]; truncated: boolean }
export interface SigningInfo { configured: boolean; enabled: boolean; format: string; key: string }
export interface IdentityInfo {
  repo: { name: string; email: string };
  global: { name: string; email: string };
  effective: { name: string; email: string };
  complete: boolean;
}
export interface FileReadResult { path: string; content: string; size: number; binary: boolean; truncated: boolean }
export interface FileWriteResult { path: string; size: number; created: boolean }
export interface OpenExternalResult { ok: true; opened: string }
export interface LfsInfo { installed: boolean; tracked: boolean; attributes: string[]; pointers: string[] }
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
export interface RepoStatusesResult { checkedAt: number; statuses: RepoStatusEntry[] }
export interface UndoLastResult {
  ok: true;
  undone: Record<string, unknown>;
  entry: Record<string, unknown>;
  status: WorktreeStatus;
}

export const api = {
  health: () => get<{ ok: boolean; name: string; version: string; hasWeb: boolean }>('/api/health'),

  // ---- repos ----
  listRepos: () => get<ReposResponse>('/api/repos'),
  repoCatalog: (refresh = false) => get<RepoCatalogView>('/api/repos/catalog', { refresh: refresh ? 1 : undefined }),
  pinRepo: (path: string) => post<PinResult>('/api/repos/pin', { path }),
  unpinRepo: (path: string) => post<UnpinResult>('/api/repos/unpin', { path }),
  scanRepos: (input: ScanInput = {}) => post<ScanState>('/api/repos/scan', input),
  scanStatus: (scanId: string) => get<ScanState>('/api/repos/scan/' + encodeURIComponent(scanId)),
  cancelScan: (scanId: string) => del<ScanState>('/api/repos/scan/' + encodeURIComponent(scanId)),
  removeScanRoot: (root: string) => post<ScanRootsResult>('/api/repos/scan-roots/remove', { root }),
  openRepo: (path: string) => post<{ repo: RepoInfo; status: WorktreeStatus }>('/api/repos/open', { path }),
  initRepo: (path: string, initialBranch?: string) =>
    post<{ repo: RepoInfo; status: WorktreeStatus }>('/api/repos/init', { path, initialBranch }),
  cloneRepo: (url: string, path: string, branch?: string) =>
    post<{ repo: RepoInfo; status: WorktreeStatus }>('/api/repos/clone', { url, path, branch }),
  removeRecent: (path: string) => post<{ ok: true }>('/api/repos/remove-recent', { path }),

  // ---- github ----
  githubStatus: () => get<GithubStatus>('/api/github/status'),
  githubLogin: (token: string) => post<GithubStatus>('/api/github/login', { token }),
  githubLogout: () => post<{ authenticated: false }>('/api/github/logout'),
  githubRepos: (query = '', page = 1) => get<GithubReposResult>('/api/github/repos', { query, page }),
  githubImport: (input: GithubImportInput) =>
    post<{ repo: RepoInfo; status: WorktreeStatus }>('/api/github/import', input),
  githubInsights: (repo: string, fresh = false, signal?: AbortSignal) =>
    get<RepoInsights>('/api/github/insights', { repo, fresh: fresh ? 1 : undefined }, signal),
  fsList: (path?: string) => get<FsListResult>('/api/fs/list', { path }),
  repoInfo: (repo: string) => get<RepoInfo>('/api/repo/info', { repo }),
  snapshot: (repo: string, fresh = false) =>
    get<WorktreeStatus>('/api/repo/snapshot', { repo, fresh: fresh ? 1 : undefined }),

  // ---- worktree ----
  worktreeStatus: (repo: string) => get<WorktreeStatus>('/api/worktree/status', { repo }),
  worktreeDiff: (repo: string, path: string, staged: boolean) =>
    get<DiffResult>('/api/worktree/diff', { repo, path, staged: staged ? 1 : 0 }),
  stage: (repo: string, paths: string[]) => post<OpResult>('/api/worktree/stage', { repo, paths }),
  unstage: (repo: string, paths: string[]) => post<OpResult>('/api/worktree/unstage', { repo, paths }),
  discard: (repo: string, paths: string[]) => post<OpResult>('/api/worktree/discard', { repo, paths }),
  stageHunk: (repo: string, path: string, hunkIndex: number, staged = false) =>
    post<OpResult>('/api/worktree/stage-hunk', { repo, path, hunkIndex, staged }),
  commit: (repo: string, input: { message: string; amend?: boolean; signoff?: boolean; allowEmpty?: boolean; noVerify?: boolean; sign?: boolean }) =>
    post<{ sha: string; subject: string; output: string }>('/api/worktree/commit', { repo, ...input }),
  stageLines: (repo: string, path: string, hunkIndex: number, lines: number[], staged = false) =>
    post<OpResult>('/api/worktree/stage-lines', { repo, path, hunkIndex, lines, staged }),
  restoreFile: (repo: string, path: string, sha: string, all = false) =>
    post<OpResult>('/api/worktree/restore-file', { repo, path, sha, ...(all ? { all: true } : {}) }),
  save: (input: SaveInput) => post<SaveResult>('/api/worktree/save', input),
  undoSave: (input: UndoSaveInput) => post<UndoSaveResult>('/api/worktree/undo-save', input),

  // ---- history ----
  log: (repo: string, params: { limit?: number; skip?: number; before?: string; ref?: string; search?: string; author?: string; path?: string } = {}, signal?: AbortSignal) =>
    get<LogResult>('/api/history/log', { repo, ...params }, signal),
  commitDetail: (repo: string, sha: string, patch = false, signal?: AbortSignal) =>
    get<CommitDetail>('/api/history/commit', { repo, sha, patch: patch ? 1 : undefined }, signal),
  fileDiff: (repo: string, sha: string, path: string, signal?: AbortSignal) =>
    get<{ path: string; unified: string; binary: boolean }>('/api/history/file-diff', { repo, sha, path }, signal),
  blame: (repo: string, path: string, rev?: string, window?: { offset?: number; limit?: number }, signal?: AbortSignal) =>
    get<{ lines: BlameLine[]; hasMore?: boolean }>('/api/history/blame', { repo, path, rev, ...window }, signal),
  fileHistory: (repo: string, path: string, limit = 50) =>
    get<LogResult>('/api/history/file-history', { repo, path, limit }),
  compare: (repo: string, base: string, head: string, mode: 'branch' | 'commit' = 'branch', signal?: AbortSignal) =>
    get<CompareResult>('/api/history/compare', { repo, base, head, mode }, signal),
  compareFile: (repo: string, base: string, head: string, path: string, mode: 'branch' | 'commit' = 'branch', signal?: AbortSignal) =>
    get<CompareFileResult>('/api/history/compare-file', { repo, base, head, path, mode }, signal),
  projectCompare: (repo: string, input: { remote?: string; branch?: string; fetch?: boolean } = {}) =>
    get<ProjectCompareResult>('/api/project-compare', { repo, remote: input.remote, branch: input.branch, fetch: input.fetch === false ? 0 : 1 }),
  grep: (repo: string, query: string, ref?: string, signal?: AbortSignal) =>
    get<GrepResult>('/api/history/grep', { repo, query, ref }, signal),
  blobUrl: (repo: string, sha: string, path: string) => '/api/history/blob?' + qs({ repo, sha, path }),

  // ---- settings / identity / signing / lfs ----
  identity: (repo: string) => get<IdentityInfo>('/api/settings/identity', { repo }),
  setIdentity: (repo: string, input: { name: string; email: string; global?: boolean }) =>
    post<IdentityInfo>('/api/settings/identity', { repo, ...input }),
  signing: (repo: string) => get<SigningInfo>('/api/repo/signing', { repo }),
  setSigning: (repo: string, input: { enabled?: boolean; key?: string; format?: string }) =>
    post<SigningInfo>('/api/repo/signing', { repo, ...input }),
  lfs: (repo: string) => get<LfsInfo>('/api/lfs', { repo }),
  lfsPull: (repo: string) => post<OpResult & { skipped?: boolean }>('/api/lfs/pull', { repo }),
  readFile: (repo: string, path: string) => get<FileReadResult>('/api/fs/read', { repo, path }),
  writeFile: (repo: string, path: string, content: string, create = false) =>
    post<FileWriteResult>('/api/fs/write', { repo, path, content, create }),
  openExternal: (repo: string, path: string | undefined, target: 'explorer' | 'editor') =>
    post<OpenExternalResult>('/api/repo/open-external', { repo, path, target }),
  files: (repo: string) => get<{ files: string[] }>('/api/fs/files', { repo }),
  repoStatuses: (paths: string[], fetch = false) =>
    post<RepoStatusesResult>('/api/repos/statuses', { paths, fetch }),
  oplog: (repo: string, limit = 50) => get<{ entries: Record<string, unknown>[]; lastUndoableId: string | null }>('/api/oplog', { repo, limit }),
  undoLast: (repo: string, opId?: string) => post<UndoLastResult>('/api/oplog/undo', { repo, opId }),

  // ---- branches ----
  listBranches: (repo: string) => get<BranchesResult>('/api/branches/list', { repo }),
  createBranch: (repo: string, input: Omit<CreateBranchInput, 'repo'>) =>
    post<OpResult>('/api/branches/create', { repo, ...input }),
  checkoutBranch: (repo: string, name: string) => post<OpResult>('/api/branches/checkout', { repo, name }),
  deleteBranch: (repo: string, name: string, opts: { force?: boolean; remote?: boolean } = {}) =>
    post<OpResult>('/api/branches/delete', { repo, name, ...opts }),
  renameBranch: (repo: string, oldName: string, newName: string, force?: boolean) =>
    post<OpResult>('/api/branches/rename', { repo, oldName, newName, force }),
  mergeBranch: (repo: string, input: Omit<MergeInput, 'repo'>) => post<OpResult>('/api/branches/merge', { repo, ...input }),
  rebaseBranch: (repo: string, onto: string) => post<OpResult>('/api/branches/rebase', { repo, onto }),
  cherryPick: (repo: string, sha: string, noCommit?: boolean) =>
    post<OpResult>('/api/branches/cherry-pick', { repo, sha, noCommit }),
  reset: (repo: string, sha: string, mode: ResetInput['mode']) =>
    post<OpResult>('/api/branches/reset', { repo, sha, mode }),
  revert: (repo: string, sha: string, noCommit?: boolean) =>
    post<OpResult>('/api/branches/revert', { repo, sha, noCommit }),
  opContinue: (repo: string) => post<OpResult>('/api/ops/continue', { repo }),
  opAbort: (repo: string) => post<OpResult>('/api/ops/abort', { repo }),
  opSkip: (repo: string) => post<OpResult>('/api/ops/skip', { repo }),

  // ---- remotes ----
  listRemotes: (repo: string) => get<{ remotes: RemoteInfo[] }>('/api/remotes/list', { repo }),
  addRemote: (repo: string, name: string, url: string) => post<OpResult>('/api/remotes/add', { repo, name, url }),
  removeRemote: (repo: string, name: string) => post<OpResult>('/api/remotes/remove', { repo, name }),
  renameRemote: (repo: string, oldName: string, newName: string) =>
    post<OpResult>('/api/remotes/rename', { repo, oldName, newName }),
  setRemoteUrl: (repo: string, name: string, url: string, push?: boolean) =>
    post<OpResult>('/api/remotes/set-url', { repo, name, url, push }),
  fetchRemote: (repo: string, remote?: string, prune?: boolean) =>
    post<OpResult>('/api/remotes/fetch', { repo, remote, prune }),
  pull: (repo: string, input: Omit<PullInput, 'repo'>) => post<OpResult>('/api/remotes/pull', { repo, ...input }),
  push: (repo: string, input: Omit<PushInput, 'repo'>) => post<OpResult>('/api/remotes/push', { repo, ...input }),

  // ---- tags ----
  listTags: (repo: string) => get<{ tags: TagInfo[] }>('/api/tags/list', { repo }),
  createTag: (repo: string, input: { name: string; target?: string; message?: string; force?: boolean }) =>
    post<OpResult>('/api/tags/create', { repo, ...input }),
  deleteTag: (repo: string, name: string, remoteName?: string) =>
    post<OpResult>('/api/tags/delete', { repo, name, remoteName }),
  pushTag: (repo: string, remote: string, name?: string) =>
    post<OpResult>('/api/tags/push', { repo, remote, name }),

  // ---- stash ----
  listStashes: (repo: string) => get<{ stashes: StashEntry[] }>('/api/stash/list', { repo }),
  stashPush: (repo: string, input: Omit<StashPushInput, 'repo'>) => post<OpResult>('/api/stash/push', { repo, ...input }),
  stashApply: (repo: string, index: number, pop?: boolean) => post<OpResult>('/api/stash/apply', { repo, index, pop }),
  stashDrop: (repo: string, index: number) => post<OpResult>('/api/stash/drop', { repo, index }),
  stashShow: (repo: string, index: number) => get<{ unified: string; binary: boolean }>('/api/stash/show', { repo, index }),

  // ---- conflicts ----
  listConflicts: (repo: string) =>
    get<{ files: ConflictFile[]; operation: OperationState | null }>('/api/conflicts/list', { repo }),
  conflictFile: (repo: string, path: string) => get<ConflictFileContent>('/api/conflicts/file', { repo, path }),
  resolveConflict: (repo: string, input: Omit<ResolveConflictInput, 'repo'>) =>
    post<OpResult>('/api/conflicts/resolve', { repo, ...input }),
  markResolved: (repo: string, path: string) => post<OpResult>('/api/conflicts/mark-resolved', { repo, path }),

  // ---- advanced ----
  rebasePlan: (repo: string, base = '') => get<{ base: string; commits: RebasePlanCommit[] }>('/api/advanced/rebase-plan', { repo, base }),
  rebaseInteractive: (repo: string, base: string, steps: RebaseStep[]) =>
    post<OpResult>('/api/advanced/rebase-interactive', { repo, base, steps }),
  worktrees: (repo: string) => get<{ worktrees: WorktreeInfo[] }>('/api/worktrees', { repo }),
  addWorktree: (repo: string, input: { path: string; branch?: string; newBranch?: string; commitish?: string }) =>
    post<OpResult>('/api/worktrees/add', { repo, ...input }),
  removeWorktree: (repo: string, path: string, force?: boolean) =>
    post<OpResult>('/api/worktrees/remove', { repo, path, force }),
  pruneWorktrees: (repo: string) => post<OpResult>('/api/worktrees/prune', { repo }),
  submodules: (repo: string) => get<{ submodules: SubmoduleInfo[] }>('/api/submodules', { repo }),
  submoduleUpdate: (repo: string, input: { init?: boolean; recursive?: boolean; path?: string }) =>
    post<OpResult>('/api/submodules/update', { repo, ...input }),
  submoduleSync: (repo: string, recursive?: boolean) => post<OpResult>('/api/submodules/sync', { repo, recursive }),
  submoduleAdd: (repo: string, url: string, path: string) => post<OpResult>('/api/submodules/add', { repo, url, path }),
  bisect: (repo: string) => get<BisectState>('/api/bisect', { repo }),
  bisectStart: (repo: string, bad?: string, good?: string[]) => post<OpResult>('/api/bisect/start', { repo, bad, good }),
  bisectMark: (repo: string, term: 'good' | 'bad' | 'skip') => post<OpResult>('/api/bisect/mark', { repo, term }),
  bisectReset: (repo: string) => post<OpResult>('/api/bisect/reset', { repo }),
  cleanPreview: (repo: string) => get<CleanPreview>('/api/advanced/clean-preview', { repo }),
  clean: (repo: string, includeIgnored?: boolean, paths?: string[]) =>
    post<OpResult>('/api/advanced/clean', { repo, includeIgnored, paths }),
  reflog: (repo: string, limit = 200) => get<{ entries: ReflogEntry[] }>('/api/reflog', { repo, limit }),

  // ---- journal ----
  journal: (repo?: string, limit = 200, signal?: AbortSignal) => get<{ entries: JournalSummaryEntry[] }>('/api/journal', { repo, limit }, signal),
  journalEntry: (id: number) => get<{ entry: JournalEntry }>('/api/journal/entry', { id }),
  clearJournal: () => request<{ ok: true }>('DELETE', '/api/journal'),

  // ---- action registry (backend may be unavailable during rollout) ----
  actions: (repo: string, signal?: AbortSignal) => get<ActionListResult>('/api/actions', { repo }, signal),
  runAction: (id: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    post<Record<string, unknown>>('/api/actions/' + encodeURIComponent(id), body, signal),
};

/** 409 / 423 或仓库写锁：服务端返回的提示可直接展示，不拼 git 细节。 */
export function isWriteBusyError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 409 || err.status === 423 || err.code === 'REPO_BUSY' || err.code === 'WRITE_BUSY' || err.code === 'REPO_LOCKED';
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    return rec.status === 409 || rec.status === 423 || rec.code === 'REPO_BUSY' || rec.code === 'WRITE_BUSY' || rec.code === 'REPO_LOCKED';
  }
  return false;
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (isWriteBusyError(err)) return err.message;
    if (err.detail && err.detail !== err.message) return err.message + ' — ' + err.detail.split('\n').filter(Boolean)[0];
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export function errorDetail(err: unknown): string | undefined {
  // 写锁提示以 ApiError.message 为准，调用方的 `errorDetail(e) || errorText(e)` 会落到干净的服务端文案。
  if (isWriteBusyError(err)) return undefined;
  if (err instanceof ApiError) {
    const parts: string[] = [];
    if (err.detail) parts.push(err.detail);
    if (err.command) parts.push('$ ' + err.command);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}
