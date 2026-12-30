// GitAtlas shared types — used by both server and web.

// ---------- repository ----------
export interface UserIdentity { name: string; email: string }
export interface RemoteInfo { name: string; fetchUrl: string; pushUrl: string }

export interface OperationState {
  type: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am';
  label: string;
  detail?: string;
  step?: number;
  total?: number;
}

export interface RepoInfo {
  path: string;
  name: string;
  gitDir: string;
  branch: string | null;
  detached: boolean;
  headSha: string | null;
  isEmpty: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  remotes: RemoteInfo[];
  user: UserIdentity;
  operation: OperationState | null;
  bisectActive: boolean;
  stashCount: number;
  branchCount: number;
  tagCount: number;
  /** 本地分支名（与 branchCount 同源，供历史筛选等界面直接使用，无需额外 git 调用） */
  branchNames: string[];
  /** 标签名（与 tagCount 同源） */
  tagNames: string[];
  lastCommit: { sha: string; subject: string; date: string; author: string } | null;
}

export interface RecentRepo { path: string; name: string; lastOpened: number; exists?: boolean }

export interface OpResult {
  ok: boolean;
  conflicted?: boolean;
  output: string;
  message?: string;
}

// ---------- working tree ----------
export interface FileStatus {
  path: string;
  origPath?: string;
  indexCode: string;    // '.', 'M', 'A', 'D', 'R', 'C', 'U', '?'
  worktreeCode: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

export interface WorktreeStatus {
  repo: RepoInfo;
  files: FileStatus[];
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number; total: number };
  clean: boolean;
  /** 快照内容指纹；轮询时未变化即可跳过重渲染。 */
  revision?: string;
  /** RepoActor 分区版本向量指纹（expectedVersion 前置条件与 SSE 失效使用）。 */
  actorVersion?: string;
  /** 各可变分区的单调版本号。 */
  partitions?: { status: number; refs: number; ops: number; logHead: number; meta: number };
}

export interface DiffResult {
  path: string;
  origPath?: string;
  staged: boolean;
  untracked: boolean;
  binary: boolean;
  unified: string;
  oldText: string | null;
  newText: string | null;
}

// ---------- history ----------
export interface RefLabel { name: string; type: 'branch' | 'remote' | 'tag' | 'head' | 'other'; isHead?: boolean }

export interface CommitSummary {
  sha: string;
  shortSha: string;
  parents: string[];
  author: { name: string; email: string };
  date: string;          // author date ISO
  subject: string;
  refs: RefLabel[];
}

export interface CommitFile {
  path: string;
  origPath?: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | '?';
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface CommitDetail extends CommitSummary {
  body: string;
  committer: { name: string; email: string };
  commitDate: string;
  stats: { filesChanged: number; insertions: number; deletions: number };
  files: CommitFile[];
  /** 仅在 ?patch=1 时返回；首屏默认不拉整段 patch。 */
  diff?: string;
}

export interface LogQuery { limit?: number; skip?: number; ref?: string; search?: string; author?: string; path?: string }
export interface LogResult { commits: CommitSummary[]; hasMore: boolean; headSha: string | null; nextCursor?: string | null }

// ---------- branches ----------
export interface BranchInfo {
  name: string;
  fullName: string;
  isRemote: boolean;
  remote?: string;
  sha: string;
  shortSha: string;
  current: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone?: boolean;
  subject: string;
  date: string;
  author: string;
}
export interface BranchesResult { local: BranchInfo[]; remote: BranchInfo[]; current: string | null; detached: boolean; headSha: string | null }

export interface CreateBranchInput { repo: string; name: string; startPoint?: string; checkout?: boolean }
export interface CheckoutInput { repo: string; name: string }
export interface DeleteBranchInput { repo: string; name: string; force?: boolean; remote?: boolean }
export interface RenameBranchInput { repo: string; oldName: string; newName: string; force?: boolean }
export interface MergeInput { repo: string; branch: string; noFf?: boolean; squash?: boolean; message?: string }
export interface RebaseInput { repo: string; onto: string }
export interface CherryPickInput { repo: string; sha: string; noCommit?: boolean }
export interface ResetInput { repo: string; sha: string; mode: 'soft' | 'mixed' | 'hard' }
export interface RevertInput { repo: string; sha: string; noCommit?: boolean }

// ---------- remotes ----------
export interface FetchInput { repo: string; remote?: string; prune?: boolean }
export interface PullInput { repo: string; remote?: string; branch?: string; mode: 'ff-only' | 'merge' | 'rebase'; autostash?: boolean }
export interface PushInput { repo: string; remote?: string; branch?: string; setUpstream?: boolean; forceWithLease?: boolean; tags?: boolean; delete?: boolean }
export interface RemoteOpInput { repo: string; name: string }
export interface RemoteUrlInput { repo: string; name: string; url: string; push?: boolean }

// ---------- tags ----------
export interface TagInfo {
  name: string;
  sha: string;
  shortSha: string;
  annotated: boolean;
  message?: string;
  tagger?: string;
  date?: string;
  subject?: string;
}
export interface TagCreateInput { repo: string; name: string; target?: string; message?: string; force?: boolean }
export interface TagDeleteInput { repo: string; name: string; remoteName?: string }

// ---------- stash ----------
export interface StashEntry { index: number; ref: string; sha: string; message: string; branch: string | null; date: string }
export interface StashPushInput { repo: string; message?: string; includeUntracked?: boolean; stagedOnly?: boolean }

// ---------- reflog ----------
export interface ReflogEntry { index: number; selector: string; sha: string; shortSha: string; action: string; message: string; date: string }

// ---------- conflicts & operations ----------
export interface ConflictFile { path: string }
export interface ConflictFileContent {
  path: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  worktree: string | null;
  binary: boolean;
  hasBase: boolean;
  hasOurs: boolean;
  hasTheirs: boolean;
}
export interface ResolveConflictInput { repo: string; path: string; strategy: 'ours' | 'theirs' | 'both' | 'content'; content?: string }

// ---------- advanced ----------
export interface RebasePlanCommit { sha: string; shortSha: string; subject: string; body: string; author: string; date: string }
export interface RebaseStep { action: 'pick' | 'reword' | 'squash' | 'fixup' | 'drop'; sha: string; message?: string }
export interface RebaseInteractiveInput { repo: string; base: string; steps: RebaseStep[] }

export interface WorktreeInfo { path: string; head: string; shortHead: string; branch: string | null; detached: boolean; bare: boolean; locked: boolean; prunable: boolean; isMain: boolean }

export interface SubmoduleInfo { name: string; path: string; url: string; branch: string | null; configured: boolean; status: string; sha: string | null; describe: string }

export interface BisectLogEntry { sha: string; shortSha: string; subject: string; kind: 'start' | 'good' | 'bad' | 'skip' | 'range' | 'other'; raw: string }
export interface BisectState { active: boolean; currentSha?: string; currentSubject?: string; startSha?: string; log: BisectLogEntry[]; remaining?: number; steps?: { good: number; bad: number } }

export interface BlameLine { line: number; sha: string; shortSha: string; author: string; date: string; summary: string; text: string }

export interface JournalSummaryEntry {
  id: number;
  time: string;
  repo: string;
  command: string;
  mutating: boolean;
  exitCode: number;
  durationMs: number;
  /** 摘要里仅保留截断后的短输出；完整内容用 GET /api/journal/entry?id= 懒加载。 */
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
}

export interface JournalEntry extends JournalSummaryEntry {
  stdout: string;
  stderr: string;
  /** true 表示落盘时原始输出超过 20000 字符被截断（与摘要字段 truncated 不同） */
  outputTruncated?: boolean;
}

export interface CleanPreview { files: string[]; dirs: string[] }

export interface FsListResult {
  path: string;
  parent: string | null;
  dirs: { name: string; path: string; isRepo: boolean }[];
  isRepo: boolean;
}

export interface ApiError {
  error: string;
  detail?: string;
  command?: string;
  code?: string;
  scanId?: string;
  step?: string;
  staged?: boolean;
  reason?: string;
  [key: string]: unknown;
}

// ---------- repository catalog / discovery ----------
export type CatalogSource = 'recent' | 'pinned' | 'discovered' | 'manual';
export type CatalogEntryKind = 'worktree' | 'bare' | 'other' | 'missing';
export type ScanMode = 'quick' | 'full';
/** roots：只扫描指定/派生的少数根目录；all：扫描整台电脑的所有磁盘。 */
export type ScanScope = 'roots' | 'all';
export type ScanStatus = 'running' | 'done' | 'cancelled';
export type ScanStopReason = 'cancelled' | 'maxDirs' | 'maxMs' | 'maxRepos' | 'error';

export interface PinnedRepo { path: string; name: string; pinnedAt: number }

export interface CatalogEntry {
  path: string;
  name: string;
  exists: boolean;
  isRepo: boolean;
  kind: CatalogEntryKind;
  bare: boolean;
  openable: boolean;
  pinned: boolean;
  lastOpened: number | null;
  pinnedAt?: number;
  mtimeMs?: number;
  sources: CatalogSource[];
}

export interface ScanError { path: string; message: string }

export interface ScannedRepo {
  path: string;
  name: string;
  root: string;
  mtimeMs: number;
  kind: 'worktree' | 'bare';
}

export interface ScanState {
  scanId: string;
  status: ScanStatus;
  scope?: ScanScope;
  roots: string[];
  repos: ScannedRepo[];
  visitedDirs: number;
  skipped: number;
  complete: boolean;
  truncated: boolean;
  stoppedBy?: ScanStopReason;
  errors: ScanError[];
  elapsedMs: number;
  scannedAt: string | null;
  added: number;
  reused?: boolean;
}

export interface ScanInput { roots?: string[]; depth?: number; mode?: ScanMode; waitMs?: number; scope?: ScanScope }

export interface RepoCatalogView {
  entries: CatalogEntry[];
  scanRoots: string[];
  scannedAt: string | null;
  /** 上一次完成的扫描范围；旧数据没有该字段时按 roots 处理。 */
  scanScope?: ScanScope | null;
  truncated: boolean;
  errors: ScanError[];
}

export interface ReposResponse { recent: RecentRepo[]; pinned: PinnedRepo[] }
export interface PinResult { ok: true; entry: CatalogEntry }
export interface UnpinResult { ok: true; entry: CatalogEntry | null }
export interface ScanRootsResult { ok: true; scanRoots: string[] }

// ---------- GitHub login / import ----------
export interface GithubUser {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  htmlUrl: string | null;
}

export interface GithubStatus {
  authenticated: boolean;
  user: GithubUser | null;
}

export interface GithubRepo {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  cloneUrl: string;
  htmlUrl: string;
  defaultBranch: string;
  description: string | null;
  language: string | null;
  stars: number;
  updatedAt: string | null;
  pushedAt: string | null;
}

export interface GithubReposResult {
  repos: GithubRepo[];
  page: number;
  hasMore: boolean;
  total?: number;
}

export interface GithubImportInput {
  /** owner/repo */
  fullName: string;
  /** 可选的克隆目标目录；省略时自动放在 ~/GitAtlas/<repo>。 */
  path?: string;
  branch?: string;
}

// ---------- repo insights（项目数据） ----------
export interface InsightsRepoMeta {
  fullName: string;
  owner: string;
  name: string;
  htmlUrl: string;
  description: string | null;
  homepage: string | null;
  private: boolean;
  fork: boolean;
  archived: boolean;
  visibility: string | null;
  defaultBranch: string;
  language: string | null;
  license: string | null;
  topics: string[];
  stars: number;
  forks: number;
  watchers: number;
  openIssues: number;
  sizeKb: number;
  createdAt: string | null;
  updatedAt: string | null;
  pushedAt: string | null;
}

export interface InsightsLanguage {
  name: string;
  bytes: number;
  percent: number;
}

export interface InsightsContributor {
  login: string;
  avatarUrl: string | null;
  htmlUrl: string | null;
  contributions: number;
}

export interface InsightsWeek {
  /** 一周的开始（ISO 时间） */
  weekStart: string;
  commits: number;
  additions: number;
  deletions: number;
}

export interface InsightsIssueStats {
  openIssues: number;
  closedIssues: number;
  openPrs: number;
  closedPrs: number;
}

export interface InsightsRelease {
  tagName: string;
  name: string;
  publishedAt: string | null;
  htmlUrl: string | null;
  prerelease: boolean;
}

export interface InsightsCommit {
  sha: string;
  subject: string;
  author: string;
  date: string | null;
}

export interface InsightsBranch {
  name: string;
  headSha: string;
  subject: string;
  updatedAt: string | null;
  isCurrent: boolean;
}

export interface GithubInsights {
  meta: InsightsRepoMeta;
  languages: InsightsLanguage[];
  contributors: InsightsContributor[];
  weeks: InsightsWeek[];
  issues: InsightsIssueStats | null;
  releases: InsightsRelease[];
  /** 代码增删（code_frequency）是否可用；false 时周图只展示提交次数。 */
  hasCodeFrequency: boolean;
}

export interface LocalContributor {
  name: string;
  email: string;
  commits: number;
}

export interface LocalInsights {
  commits: number;
  branches: number;
  tags: number;
  contributors: number;
  files: number;
  /** 当前 HEAD 里所有文本/二进制文件的总字节数（近似值）。 */
  historyBytes: number;
  firstCommitAt: string | null;
  lastCommitAt: string | null;
  branchesList: InsightsBranch[];
  tagsList: string[];
  recentCommits: InsightsCommit[];
  contributorsList: LocalContributor[];
  weeks: InsightsWeek[];
  languages: InsightsLanguage[];
}

export interface NpmDailyDownloads {
  /** YYYY-MM-DD（UTC 日期） */
  day: string;
  downloads: number;
}

export interface NpmInsights {
  packageName: string;
  /** 项目 package.json 中声明的版本号。 */
  version: string | null;
  /** npm 包主页。 */
  url: string;
  /** 最近一个完整日（API 的 end）的下载量。 */
  lastDay: number | null;
  /** 最近 7 天下载量合计。 */
  lastWeek: number | null;
  /** 最近 30 天下载量合计。 */
  lastMonth: number | null;
  /** 最近 30 天每日下载量（升序）；取不到时为空数组。 */
  daily: NpmDailyDownloads[];
  rangeStart: string | null;
  rangeEnd: string | null;
}

export interface RepoInsights {
  repo: string;
  name: string;
  branch: string | null;
  headSha: string | null;
  githubFullName: string | null;
  github: GithubInsights | null;
  local: LocalInsights;
  /** 根 package.json 声明了公开 npm 包名时返回 npm 下载量；没有 npm 包或包未发布时为 null。 */
  npm: NpmInsights | null;
  /** 已识别到 npm 包但下载量接口失败时的原因。 */
  npmError: string | null;
  /** 整体取不到 GitHub 数据时的原因；未登录/无 GitHub 远端时为 null。 */
  githubError: string | null;
  /** 部分数据源失败的提示（页面仍展示其余数据）。 */
  warnings: string[];
  fetchedAt: string;
  cached: boolean;
  /** 刷新失败时回退到上次缓存的结果。 */
  stale?: boolean;
}

// ---------- atomic save / undo-save ----------
export interface SaveInput {
  repo: string;
  message?: string;
  includeUntracked?: boolean;
  push?: boolean;
  remote?: string;
}

export type SaveFileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
export interface SaveCommitFile { path: string; status: SaveFileStatus }
export type UndoUnavailableReason = 'pushed' | 'root' | 'merge' | 'detached' | 'operation' | 'not-last-save';
export interface SaveUndoInfo { available: boolean; reason?: UndoUnavailableReason }

export interface SaveCommitInfo {
  sha: string;
  subject: string;
  message: string;
  autoMessage: boolean;
  headBefore: string | null;
  branch: string | null;
  files: SaveCommitFile[];
  undo: SaveUndoInfo;
}

export type PushSkipReason = 'NO_REMOTE' | 'NO_BRANCH' | 'DETACHED_HEAD' | 'BEHIND' | 'AMBIGUOUS_REMOTE';
export type PushFailureCode = 'PUSH_REJECTED' | 'PUSH_AUTH_FAILED' | 'PUSH_NETWORK' | 'PUSH_FAILED';

export interface SavePushResult {
  attempted: boolean;
  ok: boolean;
  skipped?: PushSkipReason;
  code?: PushFailureCode;
  message?: string;
  detail?: string;
  output?: string;
  remote?: string;
  branch?: string;
}

export interface SaveResult {
  ok: true;
  created: boolean;
  commit: SaveCommitInfo | null;
  push?: SavePushResult;
  status: WorktreeStatus;
}

export interface UndoSaveInput { repo: string; sha: string; allowPushed?: boolean }

export interface UndoSaveResult {
  ok: true;
  undoneSha: string;
  head: string | null;
  subject: string;
  status: WorktreeStatus;
}
