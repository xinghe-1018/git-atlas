import { runGit } from './exec.ts';
import { apiRequest } from './github.ts';
import { readGithubAuth } from './github-auth.ts';
import { repoInfo } from './repo.ts';
import type {
  GithubInsights, InsightsBranch, InsightsCommit, InsightsContributor, InsightsIssueStats,
  InsightsLanguage, InsightsRelease, InsightsRepoMeta, InsightsWeek, LocalContributor, LocalInsights,
  NpmDailyDownloads, NpmInsights, RepoInsights, RepoInfo,
} from '../../shared/types.ts';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKS = 52;
const LOCAL_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 30;
const GIT_CONCURRENCY = 4;
const GITHUB_API_CONCURRENCY = 4;
const STALE_WARNING = '刷新失败，已返回上次缓存数据。';

interface CacheEntry { at: number; value: RepoInsights }
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<RepoInsights>>();

function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < max) { active += 1; return Promise.resolve(); }
    return new Promise((resolve) => { waiters.push(() => { active += 1; resolve(); }); });
  };
  const release = (): void => { active -= 1; const next = waiters.shift(); if (next) next(); };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try { return await task(); } finally { release(); }
  };
}

// 同一进程内限制 insights 并发：本地 git 最多 4 个，GitHub API 最多 4 个。
const gitLimiter = createLimiter(GIT_CONCURRENCY);
const githubLimiter = createLimiter(GITHUB_API_CONCURRENCY);

function runGitLimited(repo: string, args: string[], opts: Parameters<typeof runGit>[2]): ReturnType<typeof runGit> {
  return gitLimiter(() => runGit(repo, args, opts));
}

function githubApi<T>(path: string, opts: { token?: string | null; timeoutMs?: number } = {}) {
  return githubLimiter(() => apiRequest<T>(path, opts));
}

export function clearInsightsCache(): void {
  cache.clear();
  inFlight.clear();
}

// ---------- small helpers ----------

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function asNumber(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function startOfWeekMs(ms: number, weekStartsOn: 0 | 1): number {
  const d = new Date(ms);
  const day = d.getUTCDay();
  const offset = weekStartsOn === 1 ? (day + 6) % 7 : day;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - offset * 24 * 60 * 60 * 1000;
}

// ---------- GitHub remote parsing ----------

export interface GithubRemoteRef {
  owner: string;
  repo: string;
  fullName: string;
  htmlUrl: string;
}

/** 从 remote URL 识别 GitHub 仓库（https / git@ / ssh:// 都支持）。 */
export function parseGithubRemote(url: string | null | undefined): GithubRemoteRef | null {
  if (!url) return null;
  const value = url.trim();
  let owner = '';
  let repo = '';
  const https = /^(?:https?|git|ssh):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/i.exec(value);
  const scp = /^(?:[^@/]+@)?(?:www\.)?github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/?$/i.exec(value);
  if (https) {
    owner = https[1];
    repo = https[2];
  } else if (scp) {
    owner = scp[1];
    repo = scp[2];
  } else {
    return null;
  }
  repo = repo.replace(/\.git$/i, '');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  const fullName = `${owner}/${repo}`;
  return { owner, repo, fullName, htmlUrl: `https://github.com/${fullName}` };
}

async function remoteUrls(repo: string): Promise<{ name: string; url: string }[]> {
  const r = await runGitLimited(repo, ['remote', '-v'], { silent: true, timeoutMs: 10_000 });
  if (r.code !== 0) return [];
  const map = new Map<string, string>();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    if (!map.has(m[1]) || m[3] === 'fetch') map.set(m[1], m[2]);
  }
  return [...map.entries()].map(([name, url]) => ({ name, url }));
}

function pickGithubRemote(remotes: { name: string; url: string }[]): GithubRemoteRef | null {
  const ordered = [...remotes].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'));
  for (const remote of ordered) {
    const parsed = parseGithubRemote(remote.url);
    if (parsed) return parsed;
  }
  return null;
}

// ---------- local git stats ----------

const EXT_LANGUAGE: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', pyi: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', kts: 'Kotlin',
  c: 'C', h: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', hxx: 'C++', hh: 'C++',
  cs: 'C#', rb: 'Ruby', php: 'PHP', swift: 'Swift', m: 'Objective-C', mm: 'Objective-C',
  scala: 'Scala', sh: 'Shell', bash: 'Shell', zsh: 'Shell', fish: 'Shell', ps1: 'PowerShell',
  bat: 'Batchfile', cmd: 'Batchfile', html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS',
  sass: 'Sass', less: 'Less', vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
  json: 'JSON', jsonc: 'JSON', json5: 'JSON', yml: 'YAML', yaml: 'YAML', toml: 'TOML',
  xml: 'XML', md: 'Markdown', mdx: 'MDX', markdown: 'Markdown', sql: 'SQL', lua: 'Lua',
  dart: 'Dart', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', erl: 'Erlang', hs: 'Haskell',
  clj: 'Clojure', cljs: 'Clojure', zig: 'Zig', nim: 'Nim', sol: 'Solidity', proto: 'Protocol Buffer',
  tex: 'TeX', ipynb: 'Jupyter Notebook', svg: 'SVG', ini: 'INI', cfg: 'INI', conf: 'INI',
  gradle: 'Gradle', cmake: 'CMake', tf: 'HCL', hcl: 'HCL', graphql: 'GraphQL', gql: 'GraphQL',
  prisma: 'Prisma', wasm: 'WebAssembly', pl: 'Perl', pm: 'Perl', groovy: 'Groovy', coffee: 'CoffeeScript',
  less_: 'Less',
};

const BASENAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'Dockerfile', makefile: 'Makefile', 'cmakelists.txt': 'CMake', gemfile: 'Ruby',
  rakefile: 'Ruby', podfile: 'Ruby', vagrantfile: 'Ruby', jenkinsfile: 'Groovy', justfile: 'Just',
};

const IGNORED_LANGUAGE_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock', 'composer.lock',
  'poetry.lock', 'gemfile.lock', 'pipfile.lock', 'npm-shrinkwrap.json',
]);

function languageForPath(filePath: string): string | null {
  const base = filePath.toLowerCase().split('/').pop() || '';
  if (IGNORED_LANGUAGE_FILES.has(base)) return null;
  if (BASENAME_LANGUAGE[base]) return BASENAME_LANGUAGE[base];
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';
  return EXT_LANGUAGE[ext] ?? null;
}

function toLanguages(entries: Iterable<[string, number]>): InsightsLanguage[] {
  const list = [...entries].filter(([, bytes]) => bytes > 0).sort((a, b) => b[1] - a[1]);
  const total = list.reduce((sum, [, bytes]) => sum + bytes, 0);
  return list.map(([name, bytes]) => ({ name, bytes, percent: total ? round1((bytes / total) * 100) : 0 }));
}

interface LogWeekBucket { weekStart: string; commits: number; additions: number; deletions: number }

/** 解析 `git log --format=%x1e%ct --numstat`，按周累计提交与增删行。 */
export function parseLocalWeeklyLog(output: string, nowMs = Date.now()): InsightsWeek[] {
  const currentWeek = startOfWeekMs(nowMs, 1);
  const buckets: LogWeekBucket[] = [];
  for (let i = WEEKS - 1; i >= 0; i -= 1) {
    buckets.push({ weekStart: new Date(currentWeek - i * WEEK_MS).toISOString(), commits: 0, additions: 0, deletions: 0 });
  }
  const indexOf = (tsSec: number): number => {
    const weekStart = startOfWeekMs(tsSec * 1000, 1);
    const idx = WEEKS - 1 - Math.round((currentWeek - weekStart) / WEEK_MS);
    return idx >= 0 && idx < WEEKS ? idx : -1;
  };
  let current = -1;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith('\x1e')) {
      const ts = Number(line.slice(1).trim());
      current = Number.isFinite(ts) ? indexOf(ts) : -1;
      if (current >= 0) buckets[current].commits += 1;
      continue;
    }
    if (current < 0) continue;
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) continue;
    if (m[1] !== '-') buckets[current].additions += Number(m[1]);
    if (m[2] !== '-') buckets[current].deletions += Number(m[2]);
  }
  return buckets;
}

function parseNulFields(line: string): string[] {
  return line.split('\0');
}

async function computeLocalInsights(repo: string, info: RepoInfo): Promise<LocalInsights> {
  const empty: LocalInsights = {
    commits: 0, branches: 0, tags: 0, contributors: 0, files: 0, historyBytes: 0,
    firstCommitAt: null, lastCommitAt: null, branchesList: [], tagsList: [], recentCommits: [],
    contributorsList: [], weeks: [], languages: [],
  };
  if (info.isEmpty || !info.headSha) return empty;

  // 8 个独立 git 调用（受 gitLimiter 限流）；根提交与最近提交时间已并入其它命令，减少 spawn。
  const [countR, branchR, tagR, shortlogR, treeR, recentR, rootR, logR] = await Promise.all([
    runGitLimited(repo, ['rev-list', '--count', 'HEAD'], { silent: true, timeoutMs: 15_000 }),
    runGitLimited(repo, ['for-each-ref', '--sort=-committerdate', '--count=40', '--format=%(refname:short)%00%(objectname:short)%00%(committerdate:iso-strict)%00%(subject)', 'refs/heads'], { silent: true, timeoutMs: 15_000 }),
    runGitLimited(repo, ['for-each-ref', '--sort=-creatordate', '--count=20', '--format=%(refname:short)', 'refs/tags'], { silent: true, timeoutMs: 15_000 }),
    runGitLimited(repo, ['shortlog', '-sne', 'HEAD'], { silent: true, timeoutMs: 20_000 }),
    runGitLimited(repo, ['ls-tree', '-r', '-l', '-z', 'HEAD'], { silent: true, timeoutMs: 25_000 }),
    runGitLimited(repo, ['log', '-n', '12', '--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s'], { silent: true, timeoutMs: 15_000 }),
    runGitLimited(repo, ['log', '--max-parents=0', '-n', '1', '--format=%H%x1f%aI', 'HEAD'], { silent: true, timeoutMs: 15_000 }),
    runGitLimited(repo, ['log', `--since=${new Date(startOfWeekMs(Date.now(), 1) - (WEEKS - 1) * WEEK_MS).toISOString()}`, '-n', '2000', '--format=%x1e%ct', '--numstat'], { silent: true, timeoutMs: 25_000 }),
  ]);

  const commits = countR.code === 0 ? Number(countR.stdout.trim()) || 0 : 0;

  const branchesList: InsightsBranch[] = [];
  if (branchR.code === 0) {
    for (const line of branchR.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [name, headSha, updatedAt, ...subjectParts] = parseNulFields(line);
      if (!name) continue;
      branchesList.push({
        name, headSha: headSha || '', updatedAt: updatedAt || null,
        subject: subjectParts.join('\0'), isCurrent: name === info.branch,
      });
    }
  }

  const tagsList = tagR.code === 0 ? tagR.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];

  const contributorsList: LocalContributor[] = [];
  let contributorTotal = 0;
  if (shortlogR.code === 0) {
    for (const line of shortlogR.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let m = /^\s*(\d+)\t(.*?)\s+<([^>]*)>\s*$/.exec(line);
      if (m) {
        contributorsList.push({ commits: Number(m[1]), name: m[2].trim(), email: m[3].trim() });
        contributorTotal += 1;
        continue;
      }
      m = /^\s*(\d+)\t(.+)$/.exec(line);
      if (m) {
        contributorsList.push({ commits: Number(m[1]), name: m[2].trim(), email: '' });
        contributorTotal += 1;
      }
    }
    contributorsList.sort((a, b) => b.commits - a.commits);
  }

  let files = 0;
  let historyBytes = 0;
  const langBytes = new Map<string, number>();
  if (treeR.code === 0) {
    for (const entry of treeR.stdout.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const meta = entry.slice(0, tab).trim().split(/\s+/);
      const type = meta[1];
      if (type !== 'blob') continue;
      files += 1;
      const size = Number(meta[3]);
      const bytes = Number.isFinite(size) ? size : 0;
      historyBytes += bytes;
      const filePath = entry.slice(tab + 1);
      const lang = languageForPath(filePath);
      if (lang) langBytes.set(lang, (langBytes.get(lang) ?? 0) + bytes);
    }
  }

  const recentCommits: InsightsCommit[] = [];
  if (recentR.code === 0) {
    for (const line of recentR.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\x1f');
      if (parts.length < 5) continue;
      recentCommits.push({ sha: parts[0], subject: parts.slice(4).join('\x1f'), author: parts[2], date: parts[3] || null });
    }
  }

  let firstCommitAt: string | null = null;
  if (rootR.code === 0) {
    const firstRoot = rootR.stdout.split(/\r?\n/).find((line) => line.trim());
    if (firstRoot) {
      const [rootSha, ...dateParts] = firstRoot.split('\x1f');
      if (rootSha?.trim()) firstCommitAt = dateParts.join('\x1f').trim() || null;
    }
  }
  // `log -1 --format=%aI` 与 recentR 第一行的 %aI 等价，不再单独 spawn。
  const lastCommitAt = recentR.code === 0 ? recentCommits[0]?.date ?? null : null;
  const weeks = logR.code === 0 ? parseLocalWeeklyLog(logR.stdout) : [];

  return {
    commits,
    branches: branchesList.length,
    tags: tagsList.length,
    contributors: contributorTotal || contributorsList.length,
    files,
    historyBytes,
    firstCommitAt,
    lastCommitAt,
    branchesList,
    tagsList,
    recentCommits,
    contributorsList,
    weeks,
    languages: toLanguages(langBytes),
  };
}

// ---------- GitHub API stats ----------

interface RawInsightsRepo {
  full_name?: unknown;
  name?: unknown;
  owner?: { login?: unknown } | null;
  html_url?: unknown;
  description?: unknown;
  homepage?: unknown;
  private?: unknown;
  fork?: unknown;
  archived?: unknown;
  visibility?: unknown;
  default_branch?: unknown;
  language?: unknown;
  license?: { spdx_id?: unknown; name?: unknown } | null;
  topics?: unknown;
  stargazers_count?: unknown;
  forks_count?: unknown;
  subscribers_count?: unknown;
  watchers_count?: unknown;
  open_issues_count?: unknown;
  size?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  pushed_at?: unknown;
}

interface RawActivityWeek { week?: unknown; total?: unknown }
interface RawRelease { tag_name?: unknown; name?: unknown; published_at?: unknown; created_at?: unknown; html_url?: unknown; prerelease?: unknown; draft?: unknown }
interface RawContributor { login?: unknown; avatar_url?: unknown; html_url?: unknown; contributions?: unknown; type?: unknown }

function toMeta(raw: RawInsightsRepo, fullName: string): InsightsRepoMeta {
  const owner = asString(raw.owner?.login) ?? fullName.split('/')[0] ?? '';
  const name = asString(raw.name) ?? fullName.split('/')[1] ?? fullName;
  const licenseRaw = raw.license && typeof raw.license === 'object' ? raw.license : null;
  const spdx = licenseRaw ? asString(licenseRaw.spdx_id) : null;
  const licenseName = licenseRaw ? asString(licenseRaw.name) : null;
  const license = spdx && spdx !== 'NOASSERTION' ? spdx : licenseName;
  return {
    fullName: asString(raw.full_name) ?? fullName,
    owner,
    name,
    htmlUrl: asString(raw.html_url) ?? `https://github.com/${fullName}`,
    description: asString(raw.description),
    homepage: asString(raw.homepage),
    private: raw.private === true,
    fork: raw.fork === true,
    archived: raw.archived === true,
    visibility: asString(raw.visibility),
    defaultBranch: asString(raw.default_branch) ?? 'main',
    language: asString(raw.language),
    license,
    topics: Array.isArray(raw.topics) ? raw.topics.filter((t): t is string => typeof t === 'string' && t.trim() !== '').slice(0, 12) : [],
    stars: asNumber(raw.stargazers_count),
    forks: asNumber(raw.forks_count),
    watchers: asNumber(raw.subscribers_count) || asNumber(raw.watchers_count),
    openIssues: asNumber(raw.open_issues_count),
    sizeKb: asNumber(raw.size),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
    pushedAt: asString(raw.pushed_at),
  };
}

function friendlyGithubError(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return '读取 GitHub 数据失败，请稍后再试。';
}

async function statsArray<T>(path: string, token: string | null): Promise<T[]> {
  // GitHub 统计接口首次请求可能返回 202 空体（后台正在计算），隔几秒多试几次。
  const waits = [1000, 2000, 3000];
  for (let attempt = 0; attempt <= waits.length; attempt += 1) {
    const res = await githubApi<unknown>(path, { token, timeoutMs: 15_000 });
    if (Array.isArray(res.data) && res.data.length > 0) return res.data as T[];
    if (attempt < waits.length) await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
  }
  return [];
}

function parseCodeFrequency(raw: unknown[]): Map<number, { additions: number; deletions: number }> {
  const map = new Map<number, { additions: number; deletions: number }>();
  for (const item of raw) {
    let week: number | null = null;
    let additions = 0;
    let deletions = 0;
    if (Array.isArray(item)) {
      week = typeof item[0] === 'number' ? item[0] : null;
      additions = asNumber(item[1]);
      // GitHub code_frequency 的 deletions 为负数，这里统一成非负的删除行数
      deletions = Math.abs(asNumber(item[2]));
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      week = typeof obj.week === 'number' ? obj.week : null;
      additions = asNumber(obj.additions);
      deletions = Math.abs(asNumber(obj.deletions));
    }
    if (week !== null) map.set(week, { additions, deletions });
  }
  return map;
}

function nearestFrequency(map: Map<number, { additions: number; deletions: number }>, week: number) {
  if (map.size === 0) return null;
  const direct = map.get(week);
  if (direct) return direct;
  let best: { additions: number; deletions: number } | null = null;
  let bestDiff = Infinity;
  for (const [ts, value] of map) {
    const diff = Math.abs(ts - week);
    if (diff < bestDiff) { bestDiff = diff; best = value; }
  }
  return bestDiff <= 3 * 24 * 60 * 60 ? best : null;
}

async function fetchGithubInsights(fullName: string, token: string | null, localWeeks: InsightsWeek[]): Promise<{
  github: GithubInsights | null; error: string | null; warnings: string[];
}> {
  const warnings: string[] = [];
  let repoRaw: RawInsightsRepo;
  try {
    const res = await githubApi<RawInsightsRepo>(`/repos/${fullName}`, { token, timeoutMs: 15_000 });
    if (!res.data || typeof res.data !== 'object') {
      throw new Error('GitHub 返回了无法识别的仓库信息。');
    }
    repoRaw = res.data;
  } catch (err) {
    return { github: null, error: friendlyGithubError(err), warnings };
  }
  const meta = toMeta(repoRaw, fullName);

  const section = async <T,>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      warnings.push(`${label}暂时取不到。`);
      return fallback;
    }
  };

  const [languagesRaw, contributorsRaw, activityRaw, frequencyRaw, releasesRaw, issues] = await Promise.all([
    section('语言统计', async () => {
      const res = await githubApi<Record<string, unknown>>(`/repos/${fullName}/languages`, { token, timeoutMs: 15_000 });
      return res.data && typeof res.data === 'object' ? res.data : {};
    }, {} as Record<string, unknown>),
    section('贡献者数据', async () => {
      const res = await githubApi<RawContributor[]>(`/repos/${fullName}/contributors?per_page=100&anon=0`, { token, timeoutMs: 15_000 });
      return Array.isArray(res.data) ? res.data : [];
    }, [] as RawContributor[]),
    section('提交活跃度', () => statsArray<RawActivityWeek>(`/repos/${fullName}/stats/commit_activity`, token), [] as RawActivityWeek[]),
    section('代码增删统计', () => statsArray<unknown>(`/repos/${fullName}/stats/code_frequency`, token), [] as unknown[]),
    section('版本发布', async () => {
      const res = await githubApi<RawRelease[]>(`/repos/${fullName}/releases?per_page=10`, { token, timeoutMs: 15_000 });
      return Array.isArray(res.data) ? res.data : [];
    }, [] as RawRelease[]),
    section<InsightsIssueStats | null>('Issue/PR 统计', async () => {
      // meta.openIssues（open_issues_count）已含 open PR，与 issues 端点总数一致：有值时省掉一次 issues 请求。
      const needOpenIssues = !meta.openIssues;
      const [openIssuesRes, openPrsRes, closedIssuesRes, closedPrsRes] = await Promise.all([
        needOpenIssues ? githubApi<unknown[]>(`/repos/${fullName}/issues?state=open&per_page=1`, { token, timeoutMs: 15_000 }) : Promise.resolve(null),
        githubApi<unknown[]>(`/repos/${fullName}/pulls?state=open&per_page=1`, { token, timeoutMs: 15_000 }),
        githubApi<unknown[]>(`/repos/${fullName}/issues?state=closed&per_page=1`, { token, timeoutMs: 15_000 }),
        githubApi<unknown[]>(`/repos/${fullName}/pulls?state=closed&per_page=1`, { token, timeoutMs: 15_000 }),
      ]);
      const openPrs = openPrsRes.total ?? 0;
      const closedPrs = closedPrsRes.total ?? 0;
      // issues 端点会把 PR 也算进去：用总数减去 PR 数。
      const openAll = meta.openIssues || openIssuesRes?.total || 0;
      const closedAll = closedIssuesRes.total ?? 0;
      return {
        openIssues: Math.max(0, openAll - openPrs),
        closedIssues: Math.max(0, closedAll - closedPrs),
        openPrs,
        closedPrs,
      };
    }, null),
  ]);

  const languages = toLanguages(Object.entries(languagesRaw).map(([name, bytes]) => [name, asNumber(bytes)] as [string, number]));

  const contributors: InsightsContributor[] = contributorsRaw
    .filter((c) => asString(c.login) !== null)
    .map((c) => ({
      login: asString(c.login) ?? '',
      avatarUrl: asString(c.avatar_url),
      htmlUrl: asString(c.html_url),
      contributions: asNumber(c.contributions),
    }))
    .sort((a, b) => b.contributions - a.contributions)
    .slice(0, 100);

  const freqMap = parseCodeFrequency(frequencyRaw);
  let weeks: InsightsWeek[] = [];
  let hasCodeFrequency = false;
  if (activityRaw.length > 0) {
    hasCodeFrequency = freqMap.size > 0;
    if (!hasCodeFrequency) warnings.push('代码增删统计暂时取不到，图表只显示提交次数。');
    weeks = activityRaw
      .filter((w) => w && typeof w.week === 'number')
      .map((w) => {
        const week = w.week as number;
        const f = nearestFrequency(freqMap, week);
        return {
          weekStart: new Date(week * 1000).toISOString(),
          commits: asNumber(w.total),
          additions: f?.additions ?? 0,
          deletions: f?.deletions ?? 0,
        };
      })
      .sort((a, b) => a.weekStart.localeCompare(b.weekStart));
  } else {
    weeks = localWeeks;
    hasCodeFrequency = localWeeks.some((w) => w.additions > 0 || w.deletions > 0);
    warnings.push('提交活跃度暂时取不到，已改用本机统计。');
  }

  const releases: InsightsRelease[] = releasesRaw
    .filter((r) => r && r.draft !== true && asString(r.tag_name) !== null)
    .map((r) => ({
      tagName: asString(r.tag_name) ?? '',
      name: asString(r.name) ?? asString(r.tag_name) ?? '',
      publishedAt: asString(r.published_at) ?? asString(r.created_at) ?? null,
      htmlUrl: asString(r.html_url),
      prerelease: r.prerelease === true,
    }));

  return {
    github: { meta, languages, contributors, weeks, issues, releases, hasCodeFrequency },
    error: null,
    warnings,
  };
}

// ---------- npm downloads ----------

const DEFAULT_NPM_API = 'https://api.npmjs.org';
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
const NPM_REQUEST_TIMEOUT_MS = 10_000;
const NPM_REGISTRY_PROBE_TIMEOUT_MS = 5_000;
const MAX_NPM_FALLBACK_CANDIDATES = 4;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const NPM_UNAVAILABLE = 'npm 下载量暂时取不到。';

function npmApiBase(): string {
  return (process.env.GIT_ATLAS_NPM_API || DEFAULT_NPM_API).replace(/\/+$/, '');
}

function npmRegistryBase(): string {
  return (process.env.GIT_ATLAS_NPM_REGISTRY || DEFAULT_NPM_REGISTRY).replace(/\/+$/, '');
}

export interface NpmManifest {
  name: string;
  version: string | null;
}

/** 从 package.json 判断是否是公开的 npm 包；private、缺少名字或名字不合法时返回 null。 */
export function parseNpmManifest(raw: string | null | undefined): NpmManifest | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.private === true) return null;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > 214 || !NPM_NAME_RE.test(name)) return null;
  const version = typeof obj.version === 'string' && obj.version.trim() !== '' ? obj.version.trim() : null;
  return { name, version };
}

/** 解析 npm downloads range 响应（按日期升序、聚合重复日期）。 */
export function parseNpmRange(raw: unknown): { daily: NpmDailyDownloads[]; rangeStart: string | null; rangeEnd: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.downloads)) return null;
  const byDay = new Map<string, number>();
  for (const item of obj.downloads) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const day = typeof row.day === 'string' ? row.day : '';
    const count = typeof row.downloads === 'number' && Number.isFinite(row.downloads) && row.downloads >= 0 ? Math.round(row.downloads) : null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || count === null) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + count);
  }
  const daily = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, downloads]) => ({ day, downloads }));
  return {
    daily,
    rangeStart: asString(obj.start) ?? daily[0]?.day ?? null,
    rangeEnd: asString(obj.end) ?? daily[daily.length - 1]?.day ?? null,
  };
}

function emptyNpmInsights(manifest: NpmManifest): NpmInsights {
  return {
    packageName: manifest.name,
    version: manifest.version,
    url: `https://www.npmjs.com/package/${manifest.name}`,
    lastDay: null,
    lastWeek: null,
    lastMonth: null,
    daily: [],
    rangeStart: null,
    rangeEnd: null,
  };
}

/** 把 npm 仓库地址或 Git 远端地址归一成 host/owner/repo，用于确认候选包确实属于当前仓库。 */
export function npmRepoIdentity(url: string | null | undefined): string | null {
  if (!url) return null;
  let value = url.trim();
  if (!value) return null;
  value = value.replace(/^git\+/i, '').replace(/#.*$/, '').trim();
  const shorthandHosts: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };
  const shorthand = /^(github|gitlab|bitbucket):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(value);
  if (shorthand) {
    const host = shorthandHosts[shorthand[1].toLowerCase()];
    return host ? `${host}/${shorthand[2].toLowerCase()}/${shorthand[3].toLowerCase()}` : null;
  }
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(value);
  if (scp) value = `https://${scp[1]}/${scp[2]}`;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (!/^(https?|ssh|git):$/i.test(parsed.protocol)) return null;
  let host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  // SSH 配置里常见 github.com-work 这类别名，归一成真实托管域名后再比较。
  for (const known of ['github.com', 'gitlab.com', 'bitbucket.org']) {
    const alias = host.startsWith(`${known}-`) || host.startsWith(`${known}.`) ? host.slice(known.length + 1) : null;
    // 只接受不带点的别名（github.com-work / github.com.work），避免把 github.com.evil.com 误认成 github.com。
    if (host === known || (alias !== null && alias !== '' && !alias.includes('.'))) { host = known; break; }
  }
  const parts = parsed.pathname.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  if (parts.length < 2) return null;
  const normalizedParts = parts.map((part) => part.toLowerCase());
  normalizedParts[normalizedParts.length - 1] = normalizedParts[normalizedParts.length - 1].replace(/\.git$/i, '');
  if (!host || normalizedParts.some((part) => !part)) return null;
  // GitLab 支持多级子组（group/sub/repo），保留完整路径，避免不同子组下的同名仓库被当成同一个。
  if (host === 'gitlab.com') return `${host}/${normalizedParts.join('/')}`;
  const repo = normalizedParts[normalizedParts.length - 1];
  const owner = normalizedParts[normalizedParts.length - 2];
  return `${host}/${owner}/${repo}`;
}

export interface NpmRegistryLatest {
  name: string;
  version: string | null;
  repositoryUrl: string | null;
}

/** 解析 npm registry 的 /{name}/latest 响应。 */
export function parseNpmRegistryLatest(raw: unknown): NpmRegistryLatest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > 214 || !NPM_NAME_RE.test(name)) return null;
  const version = typeof obj.version === 'string' && obj.version.trim() !== '' ? obj.version.trim() : null;
  let repositoryUrl: string | null = null;
  const repo = obj.repository;
  if (typeof repo === 'string') repositoryUrl = repo;
  else if (repo && typeof repo === 'object' && !Array.isArray(repo)) {
    const url = (repo as Record<string, unknown>).url;
    if (typeof url === 'string') repositoryUrl = url;
  }
  return { name, version, repositoryUrl };
}

async function fetchNpmRegistryLatest(name: string, timeoutMs = NPM_REQUEST_TIMEOUT_MS): Promise<{ kind: 'ok'; info: NpmRegistryLatest } | { kind: 'missing' } | { kind: 'error' }> {
  let res: Response;
  try {
    res = await fetch(`${npmRegistryBase()}/${encodeURIComponent(name)}/latest`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'git-atlas' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { kind: 'error' };
  }
  if (res.status === 404) return { kind: 'missing' };
  if (!res.ok) return { kind: 'error' };
  let raw: unknown;
  try { raw = await res.json(); } catch { return { kind: 'error' }; }
  const info = parseNpmRegistryLatest(raw);
  return info ? { kind: 'ok', info } : { kind: 'error' };
}

async function readHeadText(repo: string, filePath: string): Promise<string | null> {
  const r = await runGitLimited(repo, ['show', `HEAD:${filePath}`], { silent: true, timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout : null;
}

function parseManifestId(raw: string | null): NpmManifest | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id || id.length > 214 || !NPM_NAME_RE.test(id)) return null;
  const version = typeof obj.version === 'string' && obj.version.trim() !== '' ? obj.version.trim() : null;
  return { name: id, version };
}

/** 没有可用 package.json 时，按 manifest.json 的 id、目录名和远端仓库名寻找 npm 包，并用 repository 字段核对归属。 */
async function resolveFallbackNpmManifest(
  repo: string,
  info: RepoInfo,
  remotesPromise?: Promise<{ name: string; url: string }[]>,
): Promise<NpmManifest | null> {
  const remotes = remotesPromise ? await remotesPromise : await remoteUrls(repo);
  const localIds = new Set<string>();
  for (const remote of remotes) {
    const id = npmRepoIdentity(remote.url);
    if (id) localIds.add(id);
  }
  if (localIds.size === 0) return null;
  // 强候选（manifest id、远端仓库名）先并行探测；本地目录名只是弱候选，强候选全部落空且 registry 可达时才查，
  // 避免每次识别都额外把本地目录名发往 registry，也避免明明已命中却多打请求。
  const strong = new Map<string, string | null>();
  const weak = new Map<string, string | null>();
  const addCandidate = (target: Map<string, string | null>, name: string | null | undefined, version: string | null = null) => {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean || clean.length > 214 || !NPM_NAME_RE.test(clean)) return;
    // npm 包名只能用小写；目录名或 manifest id 可能带大写，按小写查询。
    const key = clean.toLowerCase();
    if (!strong.has(key) && !target.has(key)) target.set(key, version);
  };
  const manifest = parseManifestId(await readHeadText(repo, 'manifest.json'));
  if (manifest) addCandidate(strong, manifest.name, manifest.version);
  for (const remote of remotes) {
    const id = npmRepoIdentity(remote.url);
    if (id) addCandidate(strong, id.split('/').pop() ?? null, null);
  }
  addCandidate(weak, info.name, null);
  const probe = async (candidates: Map<string, string | null>): Promise<{ manifest: NpmManifest | null; reachable: boolean }> => {
    // 候选名并行探测（上限 4 个、单次 5 秒），避免多远端/断网时依次等待把项目数据页拖到几十秒。
    const probes = [...candidates.entries()].slice(0, MAX_NPM_FALLBACK_CANDIDATES);
    let reachable = probes.length === 0;
    const results = await Promise.all(probes.map(async ([key, versionHint]) => ({
      key,
      versionHint,
      reg: await fetchNpmRegistryLatest(key, NPM_REGISTRY_PROBE_TIMEOUT_MS),
    })));
    for (const { key, versionHint, reg } of results) {
      if (reg.kind !== 'error') reachable = true;
      if (reg.kind !== 'ok') continue;
      if (reg.info.name.toLowerCase() !== key) continue;
      const repoId = npmRepoIdentity(reg.info.repositoryUrl);
      if (!repoId || !localIds.has(repoId)) continue;
      return { manifest: { name: reg.info.name, version: reg.info.version || versionHint }, reachable: true };
    }
    return { manifest: null, reachable };
  };
  const first = await probe(strong);
  if (first.manifest || !first.reachable) return first.manifest;
  return (await probe(weak)).manifest;
}

async function fetchNpmDownloads(manifest: NpmManifest, knownExists: boolean): Promise<{ npm: NpmInsights | null; error: string | null }> {
  const base = emptyNpmInsights(manifest);
  const missingSinceNoData = () => (knownExists ? { npm: { ...base, version: manifest.version }, error: null } : { npm: null, error: null });
  let res: Response;
  try {
    res = await fetch(`${npmApiBase()}/downloads/range/last-month/${encodeURIComponent(manifest.name)}`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'git-atlas' },
      signal: AbortSignal.timeout(NPM_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { npm: base, error: NPM_UNAVAILABLE };
  }
  if (res.status === 404) {
    if (knownExists) return { npm: base, error: null };
    // package.json 声明了包名，但 downloads 接口可能还没有生成统计：再查 registry 区分“尚未生成”与“没有这个包”。
    const reg = await fetchNpmRegistryLatest(manifest.name);
    if (reg.kind === 'ok' && reg.info.name.toLowerCase() === manifest.name.toLowerCase()) {
      return { npm: { ...base, version: manifest.version || reg.info.version }, error: null };
    }
    // registry 也失败时无法证实这个包存在（常见于没发布过的项目），不展示未经证实的 npm 卡片和报错。
    return missingSinceNoData();
  }
  if (!res.ok) return { npm: base, error: NPM_UNAVAILABLE };
  let raw: unknown;
  try { raw = await res.json(); } catch { return { npm: base, error: NPM_UNAVAILABLE }; }
  const range = parseNpmRange(raw);
  if (!range) return { npm: base, error: NPM_UNAVAILABLE };
  // 包已存在但还没有任何下载记录：保留卡片，显示“暂无下载数据”，不当成接口错误。
  if (range.daily.length === 0) return { npm: base, error: null };
  const daily = range.daily;
  const sum = (items: NpmDailyDownloads[]) => items.reduce((n, d) => n + d.downloads, 0);
  return {
    npm: {
      ...base,
      lastDay: daily[daily.length - 1]?.downloads ?? null,
      lastWeek: sum(daily.slice(-7)),
      lastMonth: sum(daily),
      daily,
      rangeStart: range.rangeStart,
      rangeEnd: range.rangeEnd,
    },
    error: null,
  };
}

async function fetchNpmInsights(
  repo: string,
  info: RepoInfo,
  remotesPromise?: Promise<{ name: string; url: string }[]>,
): Promise<{ npm: NpmInsights | null; error: string | null }> {
  if (info.isEmpty || !info.headSha) return { npm: null, error: null };
  const pkgRaw = await readHeadText(repo, 'package.json');
  const rootManifest = pkgRaw !== null ? parseNpmManifest(pkgRaw) : null;
  if (rootManifest) return fetchNpmDownloads(rootManifest, false);
  // 根 package.json 缺失、private 或无效：尝试 manifest.json 的 id 与仓库名，且必须通过 npm repository 归属校验。
  const fallback = await resolveFallbackNpmManifest(repo, info, remotesPromise);
  if (!fallback) return { npm: null, error: null };
  return fetchNpmDownloads(fallback, true);
}

// ---------- public API ----------

async function buildInsights(repoPath: string): Promise<RepoInsights> {
  const info = await repoInfo(repoPath);
  const remotesTask = remoteUrls(repoPath);
  const npmTask = fetchNpmInsights(repoPath, info, remotesTask).catch(() => ({ npm: null, error: null as string | null }));
  const [local, remotes] = await Promise.all([computeLocalInsights(repoPath, info), remotesTask]);
  const ghRemote = pickGithubRemote(remotes);
  const githubTask = ghRemote
    ? (async () => {
      try {
        const auth = readGithubAuth();
        const res = await fetchGithubInsights(ghRemote.fullName, auth?.token ?? null, local.weeks);
        return { github: res.github, githubError: res.error, warnings: res.warnings };
      } catch (err) {
        return { github: null as GithubInsights | null, githubError: friendlyGithubError(err), warnings: [] as string[] };
      }
    })()
    : Promise.resolve({ github: null as GithubInsights | null, githubError: null as string | null, warnings: [] as string[] });
  // npm 探测与 GitHub 接口并行：npm registry 慢或被墙时不再额外叠加到 GitHub 数据的等待时间上。
  const [npmResult, ghResult] = await Promise.all([npmTask, githubTask]);
  const warnings: string[] = [];
  if (npmResult.error) warnings.push(npmResult.error);
  warnings.push(...ghResult.warnings);
  return {
    repo: repoPath,
    name: info.name,
    branch: info.branch,
    headSha: info.headSha,
    githubFullName: ghRemote?.fullName ?? null,
    github: ghResult.github,
    local,
    npm: npmResult.npm,
    npmError: npmResult.error,
    githubError: ghResult.githubError,
    warnings,
    fetchedAt: new Date().toISOString(),
    cached: false,
  };
}

function resolveInsightsTtl(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) return override;
  const env = Number(process.env.GIT_ATLAS_INSIGHTS_TTL_MS);
  if (Number.isFinite(env) && env > 0) return env;
  return LOCAL_CACHE_TTL_MS;
}

function staleFallback(entry: CacheEntry): RepoInsights {
  const warnings = [...entry.value.warnings.filter((w) => w !== STALE_WARNING), STALE_WARNING];
  return { ...entry.value, warnings, cached: true, stale: true };
}

function evictCache(ttlMs: number): void {
  const now = Date.now();
  for (const [k, entry] of cache) {
    if (now - entry.at > ttlMs * 3) cache.delete(k);
  }
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 仓库全貌数据：本地 git 统计 +（可选）GitHub API 数据；默认 60 秒缓存，fresh 绕过；并发请求合并；刷新失败回退旧缓存。 */
export async function getRepoInsights(repoPath: string, opts: { fresh?: boolean; ttlMs?: number } = {}): Promise<RepoInsights> {
  const key = repoPath.replace(/\\/g, '/').toLowerCase();
  const ttlMs = resolveInsightsTtl(opts.ttlMs);
  const now = Date.now();
  if (!opts.fresh) {
    const hit = cache.get(key);
    if (hit && now - hit.at < ttlMs) return { ...hit.value, cached: true };
  }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const task = (async (): Promise<RepoInsights> => {
    try {
      const value = await buildInsights(repoPath);
      const stale = cache.get(key);
      // GitHub 仓库 API 整体失败也算刷新失败：有旧缓存时优先返回旧数据并标记 stale。
      if (value.githubError && stale) return staleFallback(stale);
      cache.set(key, { at: Date.now(), value });
      evictCache(ttlMs);
      return value;
    } catch (err) {
      const stale = cache.get(key);
      if (stale) return staleFallback(stale);
      throw err;
    }
  })();
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}
