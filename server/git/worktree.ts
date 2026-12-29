import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { git, runGit } from './exec.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { requireString, safeRef } from './repo.ts';
import type { DiffResult, FileStatus, OpResult, WorktreeStatus } from '../../shared/types.ts';

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function normalizeRelPath(p: string): string {
  let rel = p.replace(/\\/g, '/').trim();
  while (rel.startsWith('./')) rel = rel.slice(2);
  if (!rel || rel.startsWith('/') || rel.startsWith('-') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
    throw badRequest(`无效的文件路径：${p}`);
  }
  return rel;
}

interface ParsedStatus {
  files: FileStatus[];
  branch: { oid?: string; head?: string; upstream?: string; ahead?: number; behind?: number };
}

export function parsePorcelainV2(out: string): ParsedStatus {
  const tokens = out.split('\0');
  const files: FileStatus[] = [];
  const branch: ParsedStatus['branch'] = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (t.startsWith('# ')) {
      if (t.startsWith('# branch.oid ')) branch.oid = t.slice('# branch.oid '.length);
      else if (t.startsWith('# branch.head ')) branch.head = t.slice('# branch.head '.length);
      else if (t.startsWith('# branch.upstream ')) branch.upstream = t.slice('# branch.upstream '.length);
      else if (t.startsWith('# branch.ab ')) {
        const m = /\+(\d+) -(\d+)/.exec(t);
        if (m) { branch.ahead = Number(m[1]); branch.behind = Number(m[2]); }
      }
      continue;
    }
    if (t.startsWith('1 ')) {
      const parts = t.split(' ');
      // 1 XY sub mH mI mW hH hI path...
      const xy = parts[1] || '..';
      const idx = parts.indexOf(t.split(' ').slice(8).join(' ')); // not reliable for names with spaces; rebuild from fixed field count
      void idx;
      const p = parts.slice(8).join(' ');
      files.push(makeFile(p, xy[0], xy[1]));
      continue;
    }
    if (t.startsWith('2 ')) {
      const parts = t.split(' ');
      const xy = parts[1] || '..';
      const p = parts.slice(9).join(' ');
      const orig = tokens[i + 1] || '';
      i += 1;
      const f = makeFile(p, xy[0], xy[1]);
      f.origPath = orig;
      files.push(f);
      continue;
    }
    if (t.startsWith('u ')) {
      const parts = t.split(' ');
      const xy = parts[1] || 'UU';
      const p = parts.slice(10).join(' ');
      const f = makeFile(p, xy[0], xy[1]);
      f.conflicted = true;
      f.staged = false;
      f.unstaged = false;
      files.push(f);
      continue;
    }
    if (t.startsWith('? ')) {
      const p = t.slice(2);
      files.push({ path: p, indexCode: '?', worktreeCode: '?', staged: false, unstaged: false, untracked: true, conflicted: false });
      continue;
    }
    if (t.startsWith('! ')) {
      continue;
    }
  }
  // sort: conflicted, then by path
  files.sort((a, b) => Number(b.conflicted) - Number(a.conflicted) || a.path.localeCompare(b.path, 'zh-CN'));
  return { files, branch };
}

function makeFile(p: string, x: string, y: string): FileStatus {
  return {
    path: p,
    indexCode: x === ' ' ? '.' : x,
    worktreeCode: y === ' ' ? '.' : y,
    staged: x !== '.' && x !== ' ',
    unstaged: y !== '.' && y !== ' ',
    untracked: false,
    conflicted: false,
  };
}

export async function rawStatus(repo: string): Promise<ParsedStatus> {
  const out = await git(repo, ['status', '--porcelain=v2', '-b', '-z', '--untracked-files=all']);
  return parsePorcelainV2(out);
}

export async function getWorktreeStatus(repo: string): Promise<WorktreeStatus> {
  const [parsed, repoInfo] = await Promise.all([
    rawStatus(repo),
    import('./repo.ts').then((m) => m.repoInfo(repo)),
  ]);
  const files = parsed.files;
  const counts = {
    staged: files.filter((f) => f.staged).length,
    unstaged: files.filter((f) => f.unstaged).length,
    untracked: files.filter((f) => f.untracked).length,
    conflicted: files.filter((f) => f.conflicted).length,
    total: files.length,
  };
  return { repo: repoInfo, files, counts, clean: files.length === 0 };
}

function parseNumstatAndName(out: string): void { void out; }

export async function getDiff(repo: string, rawPath: unknown, staged: boolean): Promise<DiffResult> {
  const rel = normalizeRelPath(requireString(rawPath, 'path'));
  const common = ['--no-color', '--no-ext-diff', '--unified=3'];
  const diffArgs = staged
    ? ['diff', '--cached', ...common, '--', rel]
    : ['diff', ...common, '--', rel];
  const r = await runGit(repo, diffArgs);
  if (r.code !== 0 && r.code !== 1) {
    throw new HttpError(422, firstLine(r.stderr) || '获取 diff 失败', { detail: r.stderr, command: r.command });
  }
  let unified = r.stdout;
  let untracked = false;
  let binary = false;
  const abs = path.join(repo, ...rel.split('/'));

  if (!staged && unified.trim() === '') {
    // untracked?
    const check = await runGit(repo, ['ls-files', '--error-unmatch', '--', rel], { silent: true });
    if (check.code !== 0 && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      untracked = true;
      const buf = await fsp.readFile(abs);
      if (isBinaryBuffer(buf)) {
        binary = true;
      } else {
        let text = buf.toString('utf8');
        if (text.length > 400_000) text = text.slice(0, 400_000);
        const lines = text.split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        const body = lines.map((l) => '+' + l).join('\n');
        unified = [
          `diff --git a/${rel} b/${rel}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${rel}`,
          `@@ -0,0 +${lines.length === 0 ? 0 : 1},${lines.length} @@`,
          body,
          '',
        ].join('\n');
      }
    }
  }

  if (/^Binary files |GIT binary patch/m.test(unified)) binary = true;

  let oldText: string | null = null;
  let newText: string | null = null;

  if (!binary) {
    if (staged) {
      oldText = await showText(repo, `HEAD:${rel}`);
      newText = await showText(repo, `:${rel}`);
    } else if (untracked) {
      oldText = null;
      if (fs.existsSync(abs) && fs.statSync(abs).size <= 2_000_000) {
        newText = await fsp.readFile(abs, 'utf8');
      }
    } else {
      oldText = await showText(repo, `:${rel}`);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const buf = await fsp.readFile(abs);
        if (!isBinaryBuffer(buf) && buf.length <= 2_000_000) {
          newText = buf.toString('utf8');
        } else if (!isBinaryBuffer(buf)) {
          newText = buf.toString('utf8').slice(0, 2_000_000);
        } else {
          binary = true;
        }
      }
    }
    if (oldText === null && newText === null && !untracked) {
      // binary or unknown; allow unified text
    }
    // a file may be binary in git even if we could read it as text
    if (/^Binary files |GIT binary patch/m.test(unified)) {
      binary = true;
      oldText = null;
      newText = null;
    }
  }

  return { path: rel, staged, untracked, binary, unified, oldText, newText };
}

async function showText(repo: string, spec: string): Promise<string | null> {
  const r = await runGit(repo, ['show', spec], { silent: true });
  if (r.code !== 0) return null;
  if (r.stdout.length > 2_000_000) return r.stdout.slice(0, 2_000_000);
  return r.stdout;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function normalizePaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw badRequest('缺少 paths');
  return [...new Set(paths.map((p) => normalizeRelPath(String(p))))];
}

function okFromResult(r: { stdout: string; stderr: string; code: number; command: string }): OpResult {
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr || r.stdout) || 'git 执行失败', {
      code: 'GIT_FAILED', detail: (r.stderr || r.stdout || '').trim(), command: r.command,
    });
  }
  return { ok: true, output: (r.stdout + r.stderr).trim() };
}

export async function stagePaths(repo: string, paths: unknown): Promise<OpResult> {
  const list = normalizePaths(paths);
  return okFromResult(await runGit(repo, ['add', '--', ...list]));
}

export async function unstagePaths(repo: string, paths: unknown): Promise<OpResult> {
  const list = normalizePaths(paths);
  const hasHead = (await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true })).code === 0;
  if (hasHead) {
    return okFromResult(await runGit(repo, ['restore', '--staged', '--', ...list]));
  }
  return okFromResult(await runGit(repo, ['rm', '--cached', '-r', '-f', '--ignore-unmatch', '--', ...list]));
}

export async function discardPaths(repo: string, paths: unknown): Promise<OpResult> {
  const list = normalizePaths(paths);
  const status = await rawStatus(repo);
  const byPath = new Map(status.files.map((f) => [f.path, f]));
  const outputs: string[] = [];
  const hasHead = (await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true })).code === 0;

  for (const rel of list) {
    const info = byPath.get(rel);
    if (!info) continue;
    if (info.untracked) {
      const r = await runGit(repo, ['clean', '-fd', '--', rel]);
      outputs.push(r.stdout + r.stderr);
      continue;
    }
    const inHead = hasHead && (await runGit(repo, ['cat-file', '-e', `HEAD:${rel}`], { silent: true })).code === 0;
    if (info.conflicted && inHead) {
      const r = await runGit(repo, ['checkout', 'HEAD', '--', rel]);
      if (r.code !== 0) {
        const r2 = await runGit(repo, ['restore', '--staged', '--worktree', '--source=HEAD', '--', rel]);
        if (r2.code !== 0) throw new HttpError(422, firstLine(r2.stderr || r.stderr) || '放弃修改失败', { detail: r2.stderr || r.stderr, command: r2.command });
      }
      outputs.push(r.stdout + r.stderr);
    } else if (!inHead) {
      // staged new file not in HEAD → unstage and delete worktree copy
      const r = await runGit(repo, ['rm', '--cached', '-f', '--ignore-unmatch', '--', rel]);
      if (r.code !== 0) throw new HttpError(422, firstLine(r.stderr) || '放弃修改失败', { detail: r.stderr, command: r.command });
      const abs = path.join(repo, ...rel.split('/'));
      if (fs.existsSync(abs)) await fsp.rm(abs, { recursive: true, force: true });
      outputs.push(r.stdout + r.stderr);
    } else {
      const r = await runGit(repo, ['restore', '--staged', '--worktree', '--source=HEAD', '--', rel]);
      if (r.code !== 0) throw new HttpError(422, firstLine(r.stderr) || '放弃修改失败', { detail: r.stderr, command: r.command });
      outputs.push(r.stdout + r.stderr);
    }
  }
  return { ok: true, output: outputs.join('\n').trim() };
}

/** 拆分 unified diff：返回头部与各个 hunk 的文本 */
export function splitUnifiedHunks(diff: string): { header: string; hunks: string[] } {
  const lines = diff.split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@ '));
  if (first < 0) return { header: diff.replace(/\n+$/, ''), hunks: [] };
  const header = lines.slice(0, first).join('\n');
  const hunks: string[] = [];
  let cur: string[] | null = null;
  for (let i = first; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@ ')) {
      if (cur) hunks.push(finishHunk(cur));
      cur = [l];
    } else if (cur) {
      cur.push(l);
    }
  }
  if (cur) hunks.push(finishHunk(cur));
  return { header, hunks: hunks.filter((h) => h.length > 0) };
}

function finishHunk(lines: string[]): string {
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

export async function stageHunk(repo: string, input: { path?: unknown; hunkIndex?: unknown; staged?: unknown }): Promise<OpResult> {
  const rel = normalizeRelPath(requireString(input.path, 'path'));
  const hunkIndex = Number(input.hunkIndex);
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0) throw badRequest('无效的 hunkIndex');
  const fromStaged = input.staged === true;
  const diffArgs = fromStaged
    ? ['diff', '--cached', '--no-color', '--no-ext-diff', '--unified=3', '--', rel]
    : ['diff', '--no-color', '--no-ext-diff', '--unified=3', '--', rel];
  const diffRes = await runGit(repo, diffArgs);
  if (diffRes.code !== 0 && diffRes.code !== 1) throw new HttpError(422, firstLine(diffRes.stderr) || '读取 diff 失败', { detail: diffRes.stderr, command: diffRes.command });
  const { header, hunks } = splitUnifiedHunks(diffRes.stdout);
  if (hunkIndex >= hunks.length) throw badRequest(`hunk 不存在（索引 ${hunkIndex}，共 ${hunks.length} 个）`);
  const patch = header + '\n' + hunks[hunkIndex] + '\n';
  const applyArgs = ['apply', '--cached', '--whitespace=nowarn', ...(fromStaged ? ['-R'] : []), '-'];
  const r = await runGit(repo, applyArgs, { input: patch });
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr) || '应用 hunk 失败（文件可能已变化，请刷新后重试）', { detail: r.stderr, command: r.command });
  }
  return { ok: true, output: r.stdout + r.stderr, message: fromStaged ? '已取消暂存该块' : '已暂存该块' };
}

export async function commitChanges(repo: string, body: Record<string, unknown>): Promise<{ sha: string; subject: string; output: string }> {
  const message = typeof body.message === 'string' ? body.message.replace(/\r\n/g, '\n') : '';
  if (!message.trim()) throw badRequest('提交信息不能为空');
  const args = ['commit'];
  if (body.amend) args.push('--amend');
  if (body.signoff) args.push('--signoff');
  if (body.allowEmpty) args.push('--allow-empty');
  if (body.noVerify) args.push('--no-verify');
  args.push('-m', message);
  const r = await runGit(repo, args, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr || r.stdout) || '提交失败', { code: 'GIT_FAILED', detail: (r.stderr || r.stdout || '').trim(), command: r.command });
  }
  const shaOut = await runGit(repo, ['rev-parse', 'HEAD']);
  const sha = shaOut.stdout.trim();
  const subjOut = await runGit(repo, ['log', '-1', '--format=%s']);
  return { sha, subject: subjOut.stdout.trim(), output: (r.stdout + r.stderr).trim() };
}

export { normalizeRelPath, safeRef };
