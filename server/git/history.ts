import { git, runGit } from './exec.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { requireString, safeRef } from './repo.ts';
import { normalizeRelPath } from './worktree.ts';
import { normPath } from './repo-paths.ts';
import { cachedLoad, cacheKey } from './read-cache.ts';
import { repoStateSignature } from './session.ts';
import { getLogIndex, peekLogIndex, queryLogIndex } from './log-index.ts';
import { detectCommitGraph, runLogWithCommitGraph } from './commit-graph.ts';
import type { BlameLine, CommitDetail, CommitFile, CommitSummary, LogResult, RefLabel } from '../../shared/types.ts';

const FIELD = '\x00';
const RECORD = '\x1e';
export const LOG_FORMAT = '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%D%x1e';

export function parseRefs(decor: string): RefLabel[] {
  const out: RefLabel[] = [];
  if (!decor) return out;
  for (const raw of decor.split(', ')) {
    const t = raw.trim();
    if (!t) continue;
    if (t === 'HEAD') { out.push({ name: 'HEAD', type: 'head', isHead: true }); continue; }
    if (t.startsWith('HEAD -> ')) {
      const target = t.slice('HEAD -> '.length).replace(/^refs\/heads\//, '');
      out.push({ name: target, type: 'branch', isHead: true });
      continue;
    }
    if (t.startsWith('tag: ')) {
      const name = t.slice(5).replace(/^refs\/tags\//, '');
      out.push({ name, type: 'tag' });
      continue;
    }
    if (t.includes(' -> ')) {
      const right = t.split(' -> ')[1].replace(/^refs\/remotes\//, '').replace(/^refs\/heads\//, '');
      out.push({ name: right, type: right.includes('/') ? 'remote' : 'branch' });
      continue;
    }
    if (t.startsWith('refs/heads/')) { out.push({ name: t.slice('refs/heads/'.length), type: 'branch' }); continue; }
    if (t.startsWith('refs/remotes/')) { out.push({ name: t.slice('refs/remotes/'.length), type: 'remote' }); continue; }
    if (t.startsWith('refs/tags/')) { out.push({ name: t.slice('refs/tags/'.length), type: 'tag' }); continue; }
    if (t.startsWith('refs/')) { out.push({ name: t.slice(5), type: 'other' }); continue; }
    out.push({ name: t, type: 'other' });
  }
  // de-dup
  const seen = new Set<string>();
  return out.filter((r) => { const k = r.type + ':' + r.name; if (seen.has(k)) return false; seen.add(k); return true; });
}

export function parseLogRecords(stdout: string): CommitSummary[] {
  const commits: CommitSummary[] = [];
  for (const rawRecord of stdout.split(RECORD)) {
    const rec = rawRecord.replace(/^\r?\n/, '');
    if (!rec.trim()) continue;
    const f = rec.split(FIELD);
    if (f.length < 7) continue;
    const sha = f[0].trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    commits.push({
      sha,
      shortSha: sha.slice(0, 7),
      parents: f[1].split(/\s+/).filter(Boolean),
      author: { name: f[2], email: f[3] },
      date: f[4],
      subject: f[5],
      refs: parseRefs(f[6]),
    });
  }
  return commits;
}

export interface LogArgs { limit?: number; skip?: number; ref?: string; search?: string; author?: string; path?: string; follow?: boolean; before?: string }

export async function getLog(repo: string, q: LogArgs): Promise<LogResult> {
  // 过滤查询（搜索/作者/路径）走全量历史索引：首次懒建一次 git log，之后 0 spawn；带 ref 或 --follow 时仍走 git。
  const hasRef = !!(q.ref && q.ref.trim() && q.ref !== 'all');
  const filtered = !!(q.search?.trim() || q.author?.trim() || q.path?.trim());
  if (!hasRef && !q.follow && filtered) {
    const index = await getLogIndex(repo);
    return queryLogIndex(index, q);
  }
  // 索引已热时，普通分页也直接读索引（同一份全量视图，翻页一致且无 spawn）。
  if (!hasRef && !q.follow) {
    const warm = peekLogIndex(repo);
    if (warm) return queryLogIndex(warm, q);
  }
  // 读缓存：key = 仓库引用状态签名 + 查询参数；写入/外部 git 改引用后签名变化自动 miss。
  const key = cacheKey(['log', normPath(repo), repoStateSignature(repo), q]);
  return cachedLoad(key, () => getLogUncached(repo, q));
}

async function getLogUncached(repo: string, q: LogArgs): Promise<LogResult> {
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
  // 游标分页：before=<sha> 时直接以该提交为起点并跳过它本身（避免深 skip 重走），保留 skip 兼容旧调用。
  const before = typeof q.before === 'string' && /^[0-9a-fA-F]{7,64}$/.test(q.before.trim()) ? q.before.trim() : null;
  const skip = before ? 1 : Math.max(Number(q.skip) || 0, 0);
  const args: string[] = ['log', '--date-order', '--no-color', '--decorate=full', `--max-count=${limit + 1}`, `--skip=${skip}`, LOG_FORMAT];
  if (q.follow && !before) args.push('--follow');
  if (before) {
    args.push(safeRef(before, 'before'));
  } else if (q.ref && q.ref.trim() && q.ref !== 'all') {
    args.push(safeRef(q.ref, 'ref'));
  } else {
    // --all 会把 refs/stash 及其内部 index/untracked 提交也算进历史；时间线只应出现用户保存的记录。
    args.push('--exclude=refs/stash', '--all');
  }
  if (q.search && q.search.trim()) {
    args.push('--fixed-strings', '--regexp-ignore-case', `--grep=${q.search.trim()}`);
  }
  if (q.author && q.author.trim()) {
    args.push(`--author=${q.author.trim()}`);
  }
  if (q.path && q.path.trim()) {
    args.push('--', normalizeRelPath(q.path));
  }
  // 只读探测：仓库已有 commit-graph 时强制在本次进程内启用（不写 config / graph），加速长历史遍历。
  const graph = await detectCommitGraph(repo);
  const r = graph.present
    ? await runLogWithCommitGraph(repo, args.slice(1), { useCommitGraph: 'on' })
    : await runGit(repo, args);
  if (r.code !== 0) {
    if (/does not have any commits|unknown revision|bad revision|ambiguous argument/i.test(r.stderr) && /does not have any commits/i.test(r.stderr)) {
      return { commits: [], hasMore: false, headSha: null };
    }
    throw new HttpError(422, firstLine(r.stderr) || '读取提交历史失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
  }
  const all = parseLogRecords(r.stdout);
  const commits = all.slice(0, limit);
  // HEAD 指向的提交会带上 isHead 装饰（含 detached HEAD）；找不到再退回一次 rev-parse。
  let headSha: string | null = null;
  for (const c of all) {
    if (c.refs.some((ref) => ref.isHead)) { headSha = c.sha; break; }
  }
  if (!headSha) {
    const headOut = await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true });
    headSha = headOut.code === 0 ? headOut.stdout.trim() : null;
  }
  const hasMore = all.length > limit;
  return { commits, hasMore, headSha, nextCursor: hasMore ? commits[commits.length - 1].sha : null };
}

function diffTreeBaseArgs(sha: string, parents: string[]): string[] {
  if (parents.length > 0) return [parents[0], sha];
  return ['--root', sha];
}

const DETAIL_FORMAT = '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s%x00%b%x00%D%x1e';

type CommitMeta = CommitSummary & { body: string; committer: { name: string; email: string }; commitDate: string };

function parseCommitMetaRecord(rec: string): CommitMeta {
  const f = rec.split(FIELD);
  if (f.length < 11) throw new HttpError(422, '解析提交信息失败');
  const actualSha = f[0].trim();
  return {
    sha: actualSha,
    shortSha: actualSha.slice(0, 7),
    parents: f[1].split(/\s+/).filter(Boolean),
    author: { name: f[2], email: f[3] },
    date: f[4],
    committer: { name: f[5], email: f[6] },
    commitDate: f[7],
    subject: f[8],
    body: f[9].replace(/\s+$/, ''),
    refs: parseRefs(f[10]),
  };
}

async function getCommitMeta(repo: string, sha: string): Promise<CommitMeta> {
  const key = cacheKey(['meta', normPath(repo), repoStateSignature(repo), sha]);
  return cachedLoad(key, async () => {
    const r = await runGit(repo, ['show', '-s', '--no-color', '--decorate=full', DETAIL_FORMAT, sha]);
    if (r.code !== 0) {
      throw new HttpError(422, firstLine(r.stderr) || '读取提交失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
    }
    const rec = r.stdout.split(RECORD)[0].replace(/^\r?\n/, '');
    return parseCommitMetaRecord(rec);
  });
}

interface NameStatusEntry { status: CommitFile['status']; path: string; origPath?: string }

/** 解析 --raw -z 的 token 流（:modes shas STATUS + path；R/C 为 old+new）。返回条目与消费到的位置。 */
function parseRawTokens(tokens: string[], start: number): { entries: NameStatusEntry[]; next: number } {
  const res: NameStatusEntry[] = [];
  let i = start;
  while (i < tokens.length && tokens[i].startsWith(':')) {
    const t = tokens[i];
    const sp = t.lastIndexOf(' ');
    const statusField = sp >= 0 ? t.slice(sp + 1) : 'M';
    const code = (statusField[0] || 'M') as CommitFile['status'];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) res.push({ status: code, path: newPath, origPath: oldPath });
      i += 3;
    } else {
      const p = tokens[i + 1];
      if (p !== undefined) res.push({ status: code, path: p });
      i += 2;
    }
  }
  return { entries: res, next: i };
}

function parseNumstatTokens(tokens: string[]): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const map = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) { i += 1; continue; }
    const parts = t.split('\t');
    if (parts.length >= 3) {
      const additions = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
      const deletions = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
      const binary = parts[0] === '-' && parts[1] === '-';
      const p = parts.slice(2).join('\t');
      if (p === '') {
        const oldPath = tokens[i + 1];
        const newPath = tokens[i + 2];
        if (newPath !== undefined) map.set(newPath, { additions, deletions, binary });
        i += 3;
      } else {
        map.set(p, { additions, deletions, binary });
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return map;
}

export async function getCommitDetail(repo: string, rawSha: string, opts: { patch?: boolean } = {}): Promise<CommitDetail> {
  const sha = safeRef(rawSha, 'sha');
  const key = cacheKey(['detail', normPath(repo), repoStateSignature(repo), sha, Boolean(opts.patch)]);
  return cachedLoad(key, async () => {
    // 一次 git 进程同时取提交元信息 + 文件清单 + 增删行（--raw --numstat -z）。
    // -m --first-parent：合并提交按第一父提交比较，与之前 diff-tree parent1..sha 的语义一致；
    // 不加 -m 时 git show 对合并提交会省略 --raw 行。
    const showArgs = [
      'show', '--no-color', '--no-ext-diff', '-M', '--root', '-m', '--first-parent',
      '--raw', '--numstat', '-z', '--decorate=full', DETAIL_FORMAT, sha,
    ];
    const r = await runGit(repo, showArgs);
    if (r.code !== 0) {
      throw new HttpError(422, firstLine(r.stderr) || '读取提交失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
    }
    const sep = r.stdout.indexOf(RECORD);
    if (sep < 0) throw new HttpError(422, '解析提交详情失败');
    const meta = parseCommitMetaRecord(r.stdout.slice(0, sep).replace(/^\r?\n/, ''));
    // 记录分隔符之后在 -z 模式下紧跟 NUL（可能带换行），随后是 --raw tokens，再接 --numstat tokens。
    const rest = r.stdout.slice(sep + 1).replace(/^[\0\r\n]+/, '');
    const tokens = rest.split('\0');
    const { entries, next } = parseRawTokens(tokens, 0);
    const nums = parseNumstatTokens(tokens.slice(next));
    const files: CommitFile[] = entries.map((e) => {
      const n = nums.get(e.path);
      return {
        path: e.path,
        origPath: e.origPath,
        status: e.status,
        additions: n?.additions ?? 0,
        deletions: n?.deletions ?? 0,
        binary: n?.binary ?? false,
      };
    });
    let patchOut: string | null = null;
    if (opts.patch) {
      const base = diffTreeBaseArgs(meta.sha, meta.parents);
      const patchRes = await runGit(repo, ['diff-tree', '-r', '--no-commit-id', '-M', '--no-color', '--no-ext-diff', '--patch', ...base]);
      patchOut = patchRes.code === 0 ? patchRes.stdout : '';
    }
    const result: CommitDetail = {
      ...meta,
      body: meta.body,
      stats: {
        filesChanged: files.length,
        insertions: files.reduce((s, f) => s + f.additions, 0),
        deletions: files.reduce((s, f) => s + f.deletions, 0),
      },
      files,
    };
    if (patchOut !== null) result.diff = patchOut;
    return result;
  });
}


export async function getFileDiff(repo: string, rawSha: string, rawPath: string): Promise<{ path: string; unified: string; binary: boolean }> {
  const sha = safeRef(rawSha, 'sha');
  const rel = normalizeRelPath(requireString(rawPath, 'path'));
  const key = cacheKey(['file-diff', normPath(repo), sha, rel]);
  return cachedLoad(key, async () => {
    const meta = await getCommitMeta(repo, sha);
    const base = diffTreeBaseArgs(meta.sha, meta.parents);
    const r = await runGit(repo, ['diff-tree', '-r', '--no-commit-id', '-M', '--no-color', '--no-ext-diff', '--patch', ...base, '--', rel]);
    if (r.code !== 0) {
      throw new HttpError(422, firstLine(r.stderr) || '读取文件 diff 失败', { detail: r.stderr.trim(), command: r.command });
    }
    const binary = /^Binary files |GIT binary patch/m.test(r.stdout);
    // 提交内容不可变（按 sha 缓存）；路径校验已在上方完成。
    return { path: rel, unified: r.stdout, binary };
  });
}


const MAX_BLOB_BYTES = 10 * 1024 * 1024;

export interface BlobResult {
  data: Buffer;
  contentType: string;
  size: number;
  sha: string;
}

function blobContentType(rel: string): string {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'svg': return 'image/svg+xml';
    default: return 'application/octet-stream';
  }
}

export async function getBlob(repo: string, rawSha: unknown, rawPath: unknown): Promise<BlobResult> {
  const rel = normalizeRelPath(requireString(rawPath, 'path'));
  const ref = safeRef(rawSha, 'sha');
  const rev = await runGit(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { silent: true });
  const full = rev.stdout.trim();
  if (rev.code !== 0 || !full) {
    throw new HttpError(422, `无效的 sha：找不到提交 ${ref}`, { code: 'INVALID_REF', detail: rev.stderr.trim(), command: rev.command });
  }
  const tree = await runGit(repo, ['ls-tree', '-z', full, '--', rel], { silent: true });
  if (tree.code !== 0 || !tree.stdout) {
    throw new HttpError(404, `该提交中不存在文件：${rel}`, { code: 'FILE_NOT_FOUND' });
  }
  const entry = tree.stdout.split('\0').find((t) => t.length > 0) ?? '';
  const tab = entry.indexOf('\t');
  const left = (tab >= 0 ? entry.slice(0, tab) : entry).split(/\s+/);
  const type = left[1] ?? '';
  const blobSha = left[2] ?? '';
  if (type !== 'blob' || !/^[0-9a-f]{40,64}$/.test(blobSha)) {
    throw new HttpError(400, `只能读取文件，不能读取 ${type || '非文件'}：${rel}`, { code: 'NOT_A_FILE' });
  }
  const sizeRes = await runGit(repo, ['cat-file', '-s', blobSha], { silent: true });
  const size = Number(sizeRes.stdout.trim());
  if (sizeRes.code !== 0 || !Number.isFinite(size)) {
    throw new HttpError(422, firstLine(sizeRes.stderr) || '读取文件大小失败', { code: 'GIT_FAILED', detail: sizeRes.stderr.trim(), command: sizeRes.command });
  }
  if (size > MAX_BLOB_BYTES) {
    throw new HttpError(413, `文件过大（${size} 字节，上限 ${MAX_BLOB_BYTES} 字节）`, { code: 'BLOB_TOO_LARGE', size, limit: MAX_BLOB_BYTES });
  }
  const r = await runGit(repo, ['cat-file', 'blob', blobSha], { rawStdout: true, silent: true });
  if (r.code !== 0 || !r.stdoutBuffer) {
    throw new HttpError(422, firstLine(r.stderr) || '读取文件内容失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
  }
  return { data: r.stdoutBuffer, contentType: blobContentType(rel), size, sha: full };
}

export async function getBlame(repo: string, rawPath: string, rawRev?: string, win?: { offset?: number; limit?: number }): Promise<{ lines: BlameLine[]; hasMore?: boolean }> {
  const rel = normalizeRelPath(requireString(rawPath, 'path'));
  const revKey = rawRev && rawRev.trim() ? safeRef(rawRev, 'rev') : 'HEAD';
  const useWindow = win?.offset !== undefined || win?.limit !== undefined;
  const offset = Math.max(0, Math.floor(Number(win?.offset) || 0));
  const limit = Math.min(Math.max(Math.floor(Number(win?.limit) || 300), 1), 2000);
  const key = cacheKey(['blame', normPath(repo), repoStateSignature(repo), rel, revKey, useWindow ? `${offset}:${limit}` : 'all']);
  return cachedLoad(key, async () => {
  const args = ['blame', '--line-porcelain'];
  // 窗口化：用 git 的 -L 只让 Git 计算/输出请求范围（多取 1 行判断 hasMore），避免 5k 行文件一次传 9 MB。
  if (useWindow) args.push(`-L`, `${offset + 1},+${limit + 1}`);
  if (rawRev && rawRev.trim()) args.push(revKey);
  args.push('--', rel);
  const r = await runGit(repo, args);
  if (r.code !== 0) {
    // 窗口越过文件末尾：-L 起点超出行数时 git 会报 "has only N lines"，视作没有更多行。
    if (useWindow && /has only \d+ lines?/i.test(r.stderr)) return { lines: [], hasMore: false };
    throw new HttpError(422, firstLine(r.stderr) || '读取 blame 失败', { detail: r.stderr.trim(), command: r.command });
  }
  if (!useWindow) return { lines: parseBlame(r.stdout) };
  const all = parseBlame(r.stdout);
  return { lines: all.slice(0, limit), hasMore: all.length > limit };
  });
}

export function parseBlame(out: string): BlameLine[] {
  const lines: BlameLine[] = [];
  const metaCache = new Map<string, { author: string; date: string; summary: string }>();
  const rows = out.split(/\r?\n/);
  let curSha = '';
  let curLine = 0;
  let curAuthor = '';
  let curTime = 0;
  let curSummary = '';
  for (const row of rows) {
    if (row === '') continue;
    if (row.startsWith('\t')) {
      const cache = metaCache.get(curSha);
      const meta = cache || { author: curAuthor, date: curTime ? new Date(curTime * 1000).toISOString() : '', summary: curSummary };
      if (!cache) metaCache.set(curSha, meta);
      let author = meta.author;
      if (/^0+$/.test(curSha)) author = author || '未提交';
      lines.push({
        line: curLine,
        sha: curSha,
        shortSha: curSha.slice(0, 7),
        author,
        date: meta.date,
        summary: meta.summary,
        text: row.slice(1),
      });
      continue;
    }
    const m = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(row);
    if (m) {
      curSha = m[1];
      curLine = Number(m[2]);
      curAuthor = '';
      curTime = 0;
      curSummary = '';
      continue;
    }
    if (row.startsWith('author ')) curAuthor = row.slice('author '.length);
    else if (row.startsWith('author-time ')) curTime = Number(row.slice('author-time '.length)) || 0;
    else if (row.startsWith('summary ')) curSummary = row.slice('summary '.length);
  }
  return lines;
}
