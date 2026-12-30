import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { runGit } from './exec.ts';
import { rawStatus, parsePorcelainV2 } from './status.ts';
import { getSnapshot } from './session.ts';
import { HttpError, badRequest, firstLine } from '../errors.ts';
import { requireString, safeRef } from './repo.ts';
import { toRepoRelPath, assertRepoPath, absRepoPath } from './paths.ts';
import type { DiffResult, OpResult, WorktreeStatus } from '../../shared/types.ts';
import { getSigningInfo } from './signing.ts';

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function normalizeRelPath(p: string): string {
  return toRepoRelPath(p, 'path');
}

export { rawStatus, parsePorcelainV2 };

export async function getWorktreeStatus(repo: string): Promise<WorktreeStatus> {
  // getWorktreeStatus 保留为「强制刷新」语义：测试会直接改文件系统 / 调用外部 git 后立即断言。
  return getSnapshot(repo, { freshStatus: true });
}

function parseNumstatAndName(out: string): void { void out; }

export async function getDiff(repo: string, rawPath: unknown, staged: boolean): Promise<DiffResult> {
  const rel = normalizeRelPath(requireString(rawPath, 'path'));
  // 拒绝 .git 与经符号链接 / junction 逃出仓库的路径（未跟踪文件读取与 .git/config 外泄面）。
  await assertRepoPath(repo, rel);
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
  const abs = absRepoPath(repo, rel);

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
  await Promise.all(list.map((rel) => assertRepoPath(repo, rel)));
  return okFromResult(await runGit(repo, ['add', '--', ...list]));
}

export async function unstagePaths(repo: string, paths: unknown): Promise<OpResult> {
  const list = normalizePaths(paths);
  await Promise.all(list.map((rel) => assertRepoPath(repo, rel)));
  const hasHead = (await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true })).code === 0;
  if (hasHead) {
    return okFromResult(await runGit(repo, ['restore', '--staged', '--', ...list]));
  }
  return okFromResult(await runGit(repo, ['rm', '--cached', '-r', '-f', '--ignore-unmatch', '--', ...list]));
}

export async function discardPaths(repo: string, paths: unknown): Promise<OpResult> {
  const list = normalizePaths(paths);
  await Promise.all(list.map((rel) => assertRepoPath(repo, rel)));
  const status = await rawStatus(repo);
  const byPath = new Map(status.files.map((f) => [f.path, f]));
  const outputs: string[] = [];
  const hasHead = (await runGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'], { silent: true })).code === 0;

  for (const rel of list) {
    const info = byPath.get(rel);
    if (!info) continue;
    if (info.untracked) {
      const r = await runGit(repo, ['clean', '-fd', '--', rel]);
      if (r.code !== 0) {
        throw new HttpError(422, firstLine(r.stderr || r.stdout) || '放弃修改失败', { code: 'GIT_FAILED', detail: (r.stderr || r.stdout || '').trim(), command: r.command });
      }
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
      const abs = absRepoPath(repo, rel);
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
  await assertRepoPath(repo, rel);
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


interface RawUnifiedHunk {
  header: string;
  body: string[];
}

function splitRawHunks(diff: string): { header: string; hunks: RawUnifiedHunk[] } {
  const lines = diff.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const first = lines.findIndex((l) => l.startsWith('@@ '));
  if (first < 0) return { header: lines.join('\n'), hunks: [] };
  const header = lines.slice(0, first).join('\n');
  const hunks: RawUnifiedHunk[] = [];
  let cur: RawUnifiedHunk | null = null;
  for (let i = first; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@ ')) {
      if (cur) hunks.push(cur);
      cur = { header: l, body: [] };
    } else if (cur) {
      cur.body.push(l);
    }
  }
  if (cur) hunks.push(cur);
  return { header, hunks };
}

function parseStrictIndex(raw: unknown, field: string): number {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0) throw badRequest(`无效的 ${field}`);
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  throw badRequest(`无效的 ${field}`);
}

export async function stageLines(repo: string, input: { path?: unknown; hunkIndex?: unknown; lines?: unknown; staged?: unknown }): Promise<OpResult> {
  const rel = normalizeRelPath(requireString(input.path, 'path'));
  await assertRepoPath(repo, rel);
  const hunkIndex = parseStrictIndex(input.hunkIndex, 'hunkIndex');
  const fromStaged = input.staged === true;
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw badRequest('lines 必须是非空数组');
  const selected = new Set<number>();
  for (const raw of input.lines) {
    const idx = parseStrictIndex(raw, 'lines 索引');
    if (selected.has(idx)) continue;
    selected.add(idx);
  }

  const diffArgs = fromStaged
    ? ['diff', '--cached', '--no-color', '--no-ext-diff', '--unified=3', '--', rel]
    : ['diff', '--no-color', '--no-ext-diff', '--unified=3', '--', rel];
  const diffRes = await runGit(repo, diffArgs);
  if (diffRes.code !== 0 && diffRes.code !== 1) {
    throw new HttpError(422, firstLine(diffRes.stderr) || '读取 diff 失败', { detail: diffRes.stderr, command: diffRes.command });
  }
  const { header, hunks } = splitRawHunks(diffRes.stdout);
  if (hunks.length === 0) throw badRequest('该文件没有可暂存的行级改动');
  if (hunkIndex >= hunks.length) throw badRequest(`hunk 不存在（索引 ${hunkIndex}，共 ${hunks.length} 个）`);
  const hunk = hunks[hunkIndex];

  let selectedChange = 0;
  for (const idx of selected) {
    if (idx < 0 || idx >= hunk.body.length) throw badRequest(`行索引超出范围：${idx}（hunk 共 ${hunk.body.length} 行）`);
    const first = hunk.body[idx][0];
    if (first !== '+' && first !== '-') throw badRequest(`只能选择新增或删除行：索引 ${idx}`);
    selectedChange += 1;
  }
  if (selectedChange === 0) throw badRequest('至少选择一行新增或删除的改动');

  const outBody: string[] = [];
  let prevDropped = false;
  for (let i = 0; i < hunk.body.length; i++) {
    const line = hunk.body[i];
    const tag = line[0];
    if (tag === '\\') {
      if (!prevDropped) outBody.push(line);
      continue; // 标记行不改变 prevDropped：它总是紧跟上一行
    }
    let keep = true;
    let out = line;
    if (selected.has(i)) {
      keep = tag === '+' || tag === '-';
    } else if (tag === '-') {
      if (fromStaged) keep = false;
      else out = ' ' + line.slice(1);
    } else if (tag === '+') {
      if (fromStaged) out = ' ' + line.slice(1);
      else keep = false;
    }
    if (keep) outBody.push(out);
    prevDropped = !keep;
  }

  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(hunk.header);
  if (!m) throw new HttpError(422, '无法解析 hunk 头', { code: 'GIT_FAILED' });
  let oldCount = 0;
  let newCount = 0;
  for (const line of outBody) {
    if (line.startsWith(' ')) { oldCount += 1; newCount += 1; }
    else if (line.startsWith('-')) oldCount += 1;
    else if (line.startsWith('+')) newCount += 1;
  }
  const newHeader = `@@ -${m[1]},${oldCount} +${m[3]},${newCount} @@${m[5] ?? ''}`;
  const patch = `${header}\n${newHeader}\n${outBody.join('\n')}\n`;
  const applyArgs = ['apply', '--cached', '--whitespace=nowarn', '--recount', ...(fromStaged ? ['-R'] : []), '-'];
  const r = await runGit(repo, applyArgs, { input: patch });
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr) || '应用行级改动失败（文件可能已变化，请刷新后重试）', { detail: r.stderr, command: r.command });
  }
  return { ok: true, output: r.stdout + r.stderr, message: fromStaged ? '已取消暂存所选行' : '已暂存所选行' };
}

export async function restoreFile(repo: string, input: { path?: unknown; sha?: unknown; all?: unknown }): Promise<OpResult> {
  const rel = normalizeRelPath(requireString(input.path, 'path'));
  await assertRepoPath(repo, rel);
  const ref = safeRef(input.sha, 'sha');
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
  const type = entry.split(/\s+/)[1] ?? '';
  if (type !== 'blob') {
    throw new HttpError(400, `只能恢复文件，不能恢复 ${type || '非文件'}：${rel}`, { code: 'NOT_A_FILE' });
  }
  // all=true：同时覆盖暂存区与工作区，用于「恢复此文件到当前版本 / 恢复到此版本」。
  // 不传时只改工作区（index 不变），保持给脚本/API 调用的原有语义。
  const args = ['restore', `--source=${full}`];
  if (input.all === true) args.push('--staged');
  args.push('--worktree', '--', rel);
  const r = await runGit(repo, args);
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr) || '恢复文件失败', { code: 'GIT_FAILED', detail: r.stderr.trim(), command: r.command });
  }
  return { ok: true, output: (r.stdout + r.stderr).trim(), message: `已把 ${rel} 恢复为 ${full.slice(0, 7)} 的版本` };
}

export async function commitChanges(repo: string, body: Record<string, unknown>): Promise<{ sha: string; subject: string; output: string }> {
  const message = typeof body.message === 'string' ? body.message.replace(/\r\n/g, '\n') : '';
  if (!message.trim()) throw badRequest('提交信息不能为空');
  const args = ['commit'];
  if (body.amend) args.push('--amend');
  if (body.signoff) args.push('--signoff');
  if (body.allowEmpty) args.push('--allow-empty');
  if (body.noVerify) args.push('--no-verify');
  if (body.sign === true) {
    const info = await getSigningInfo(repo);
    if (!info.configured) {
      throw new HttpError(400, '还没有配置签名密钥', { code: 'SIGNING_NOT_CONFIGURED' });
    }
    args.push('-S');
  }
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
