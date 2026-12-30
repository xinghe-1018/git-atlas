import { runGit } from './exec.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { requireString, safeRef } from './repo.ts';
import { normalizeRelPath } from './worktree.ts';
import { LOG_FORMAT, parseLogRecords } from './history.ts';
import type { CommitSummary } from '../../shared/types.ts';

export interface CompareRef {
  ref: string;
  sha: string;
}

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
  commits: CommitSummary[];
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

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface GrepResult {
  query: string;
  ref: string | null;
  matches: GrepMatch[];
  truncated: boolean;
}

const MAX_COMPARE_COMMITS = 200;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_QUERY = 1000;

const DIFF_COMMON = ['--no-color', '--no-ext-diff', '--find-renames'];

const STATUS_MAP: Record<string, string> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'typechange',
};

function parseMode(raw: unknown): 'branch' | 'commit' {
  if (raw === undefined || raw === null || raw === '') return 'branch';
  if (raw === 'branch' || raw === 'commit') return raw;
  throw badRequest('无效的 mode：仅支持 branch 或 commit');
}

async function resolveCommit(repo: string, raw: unknown, field: string): Promise<CompareRef> {
  const ref = safeRef(raw, field);
  const r = await runGit(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { silent: true });
  const sha = r.stdout.trim();
  if (r.code !== 0 || !sha) {
    throw new HttpError(422, `无效的 ${field}：找不到提交 ${ref}`, {
      code: 'INVALID_REF',
      detail: r.stderr.trim(),
      command: r.command,
    });
  }
  return { ref, sha };
}

interface ResolvedCompare {
  mode: 'branch' | 'commit';
  base: CompareRef;
  head: CompareRef;
  mergeBase: string | null;
  range: string;
}

async function resolveCompare(repo: string, input: { base?: unknown; head?: unknown; mode?: unknown }): Promise<ResolvedCompare> {
  const mode = parseMode(input.mode);
  const base = await resolveCommit(repo, input.base, 'base');
  const head = await resolveCommit(repo, input.head, 'head');
  let mergeBase: string | null = null;
  let range: string;
  if (mode === 'branch') {
    const mb = await runGit(repo, ['merge-base', base.sha, head.sha], { silent: true });
    const sha = mb.stdout.trim();
    if (mb.code !== 0 || !sha) {
      throw new HttpError(422, `无法找到 ${base.ref} 与 ${head.ref} 的共同祖先`, {
        code: 'NO_MERGE_BASE',
        detail: mb.stderr.trim(),
        command: mb.command,
      });
    }
    mergeBase = sha;
    range = `${sha}..${head.sha}`;
  } else {
    range = `${base.sha}..${head.sha}`;
  }
  return { mode, base, head, mergeBase, range };
}

interface NameStatusEntry {
  path: string;
  oldPath?: string;
  code: string;
}

function parseNameStatus(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split('\0');
  const out: NameStatusEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const st = tokens[i];
    if (!st) { i += 1; continue; }
    const code = st[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath === undefined || newPath === undefined) break;
      out.push({ code, oldPath, path: newPath });
      i += 3;
    } else {
      const p = tokens[i + 1];
      if (p === undefined) break;
      out.push({ code, path: p });
      i += 2;
    }
  }
  return out;
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const map = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const tokens = stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) { i += 1; continue; }
    const parts = t.split('\t');
    if (parts.length < 3) { i += 1; continue; }
    const binary = parts[0] === '-' && parts[1] === '-';
    const additions = binary ? 0 : (Number(parts[0]) || 0);
    const deletions = binary ? 0 : (Number(parts[1]) || 0);
    const p = parts.slice(2).join('\t');
    if (p === '') {
      const newPath = tokens[i + 2];
      if (newPath !== undefined) map.set(newPath, { additions, deletions, binary });
      i += 3;
    } else {
      map.set(p, { additions, deletions, binary });
      i += 1;
    }
  }
  return map;
}

async function listChanges(repo: string, range: string): Promise<CompareFileEntry[]> {
  const [nsRes, numRes] = await Promise.all([
    runGit(repo, ['diff', ...DIFF_COMMON, '--name-status', '-z', range]),
    runGit(repo, ['diff', ...DIFF_COMMON, '--numstat', '-z', range]),
  ]);
  for (const r of [nsRes, numRes]) {
    if (r.code !== 0) {
      throw new HttpError(422, firstLine(r.stderr) || '读取对比差异失败', {
        code: 'GIT_FAILED',
        detail: r.stderr.trim(),
        command: r.command,
      });
    }
  }
  const nums = parseNumstat(numRes.stdout);
  return parseNameStatus(nsRes.stdout).map((e) => {
    const n = nums.get(e.path);
    const binary = n?.binary === true;
    const mapped = STATUS_MAP[e.code] ?? 'modified';
    return {
      path: e.path,
      ...(e.oldPath !== undefined ? { oldPath: e.oldPath } : {}),
      status: binary ? 'binary' : mapped,
      additions: binary ? 0 : (n?.additions ?? 0),
      deletions: binary ? 0 : (n?.deletions ?? 0),
      binary,
    };
  });
}

export async function compareRefs(repo: string, input: { base?: unknown; head?: unknown; mode?: unknown }): Promise<CompareResult> {
  const resolved = await resolveCompare(repo, input);
  const [files, patchRes, logRes] = await Promise.all([
    listChanges(repo, resolved.range),
    runGit(repo, ['diff', ...DIFF_COMMON, '--patch', resolved.range]),
    runGit(repo, ['log', '--date-order', '--no-color', '--decorate=full', `--max-count=${MAX_COMPARE_COMMITS}`, LOG_FORMAT, resolved.range]),
  ]);
  if (patchRes.code !== 0) {
    throw new HttpError(422, firstLine(patchRes.stderr) || '读取对比补丁失败', {
      code: 'GIT_FAILED',
      detail: patchRes.stderr.trim(),
      command: patchRes.command,
    });
  }
  if (logRes.code !== 0) {
    throw new HttpError(422, firstLine(logRes.stderr) || '读取对比提交失败', {
      code: 'GIT_FAILED',
      detail: logRes.stderr.trim(),
      command: logRes.command,
    });
  }
  const commits = parseLogRecords(logRes.stdout).slice(0, MAX_COMPARE_COMMITS);
  const additions = files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = files.reduce((sum, f) => sum + f.deletions, 0);
  return {
    base: resolved.base,
    head: resolved.head,
    mergeBase: resolved.mergeBase,
    mode: resolved.mode,
    files,
    patch: patchRes.stdout,
    binary: files.some((f) => f.binary),
    stats: { files: files.length, additions, deletions, commits: commits.length },
    commits,
  };
}

export async function compareFile(repo: string, input: { base?: unknown; head?: unknown; path?: unknown; mode?: unknown }): Promise<CompareFileResult> {
  const rel = normalizeRelPath(requireString(input.path, 'path'));
  const resolved = await resolveCompare(repo, input);
  const files = await listChanges(repo, resolved.range);
  const entry = files.find((f) => f.path === rel) ?? files.find((f) => f.oldPath === rel);
  if (!entry) {
    throw new HttpError(404, `该文件不在本次对比的变更中：${rel}`, { code: 'FILE_NOT_IN_DIFF' });
  }
  const specs = entry.oldPath !== undefined ? ['--', entry.oldPath, entry.path] : ['--', entry.path];
  const r = await runGit(repo, ['diff', ...DIFF_COMMON, '--unified=3', '--patch', resolved.range, ...specs]);
  if (r.code !== 0 && r.code !== 1) {
    throw new HttpError(422, firstLine(r.stderr) || '读取文件对比差异失败', {
      code: 'GIT_FAILED',
      detail: r.stderr.trim(),
      command: r.command,
    });
  }
  const unified = r.stdout;
  const binary = entry.binary || /^Binary files |GIT binary patch/m.test(unified);
  return {
    path: entry.path,
    ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
    status: entry.status,
    unified,
    binary,
    additions: entry.additions,
    deletions: entry.deletions,
  };
}

function parseGrepRecords(out: string, query: string, ref: string | null, prefix: string, outputTruncated: boolean): GrepResult {
  const matches: GrepMatch[] = [];
  let truncated = outputTruncated;
  let pos = 0;
  while (pos < out.length) {
    const start = pos;
    const p0 = out.indexOf('\0', start);
    if (p0 < 0) { truncated = true; break; }
    const p1 = out.indexOf('\0', p0 + 1);
    if (p1 < 0) { truncated = true; break; }
    let rawPath = out.slice(start, p0);
    const lineStr = out.slice(p0 + 1, p1);
    let nl = out.indexOf('\n', p1 + 1);
    let text: string;
    if (nl < 0) {
      text = out.slice(p1 + 1);
      pos = out.length;
      truncated = true;
    } else {
      text = out.slice(p1 + 1, nl);
      pos = nl + 1;
    }
    if (text.endsWith('\r')) text = text.slice(0, -1);
    if (prefix && rawPath.startsWith(prefix)) rawPath = rawPath.slice(prefix.length);
    const line = Number(lineStr);
    if (rawPath && Number.isInteger(line) && line > 0) {
      matches.push({ path: rawPath, line, text });
      if (matches.length > MAX_GREP_MATCHES) {
        matches.length = MAX_GREP_MATCHES;
        truncated = true;
        break;
      }
    }
  }
  return { query, ref, matches, truncated };
}

export async function grepHistory(repo: string, input: { q?: unknown; query?: unknown; ref?: unknown }): Promise<GrepResult> {
  const rawQ = input.q !== undefined && input.q !== '' ? input.q : input.query;
  if (typeof rawQ !== 'string') throw badRequest('缺少搜索内容');
  const query = rawQ;
  if (!query.trim()) throw badRequest('缺少搜索内容');
  if (query.length > MAX_GREP_QUERY) throw badRequest(`搜索内容过长（上限 ${MAX_GREP_QUERY} 字符）`);
  if (/[\0\r\n]/.test(query)) throw badRequest('搜索内容不能包含换行或空字符');

  let ref: string | null = null;
  if (input.ref !== undefined && input.ref !== null && input.ref !== '') {
    if (typeof input.ref !== 'string') throw badRequest('无效的 ref');
    ref = safeRef(input.ref, 'ref');
  }

  const args = ['grep', '-n', '-I', '-F', '-z', '-e', query];
  if (ref) args.push(ref);
  args.push('--');
  const r = await runGit(repo, args);
  if (r.code === 1 && !r.stdout && !r.outputTruncated) {
    return { query, ref, matches: [], truncated: false };
  }
  if (r.code !== 0 && r.code !== 1) {
    const msg = /unable to resolve revision|bad revision|unknown revision|ambiguous argument/i.test(r.stderr)
      ? `无效的 ref：${ref ?? ''}`
      : (firstLine(r.stderr) || '搜索失败');
    throw new HttpError(422, msg, { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
  }
  if (r.code === 1 && !r.outputTruncated) {
    throw new HttpError(422, firstLine(r.stderr) || '搜索失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
  }
  return parseGrepRecords(r.stdout, query, ref, ref ? ref + ':' : '', r.outputTruncated === true);
}
