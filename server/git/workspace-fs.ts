import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { badRequest, notFound } from '../errors.ts';
import { normKey } from './repo-paths.ts';
import { runGit } from './exec.ts';

export const MAX_READ_BYTES = 512 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const MAX_LISTED_FILES = 5000;

export interface SafeRepoPath {
  /** 相对仓库根的规范化路径（正斜杠） */
  rel: string;
  /** 绝对路径 */
  abs: string;
  /** 仓库根绝对路径 */
  top: string;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function badPath(message: string): Error {
  return badRequest(message, undefined, { code: 'BAD_PATH' });
}

/**
 * 校验并解析仓库内相对路径：
 * - 拒绝绝对路径、盘符、UNC、NUL/换行、`..` 段、`.git` 内部（大小写/反斜杠/尾随点空格）；
 * - 解析后必须位于仓库根内；
 * - 通过 realpath 校验已存在的文件/最近存在祖先，拒绝符号链接/junction 逃逸。
 */
export async function resolveSafeRepoPath(top: string, rawPath: unknown): Promise<SafeRepoPath> {
  if (typeof rawPath !== 'string' || rawPath.length === 0) throw badPath('缺少 path 参数');
  if (/[\0\r\n]/.test(rawPath)) throw badPath('路径包含非法字符');
  const raw = rawPath;
  if (
    raw.startsWith('/') || raw.startsWith('\\') || raw.startsWith('//') ||
    path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)
  ) {
    throw badPath('不允许使用绝对路径');
  }
  const normalized = raw.replace(/\\/g, '/');
  const segments: string[] = [];
  for (const seg of normalized.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw badPath('路径不能包含 ..');
    const cleaned = seg.replace(/[ .]+$/g, '').toLowerCase();
    if (cleaned === '.git') throw badPath('不允许访问 .git 内部文件');
    if (process.platform === 'win32' && seg.includes(':')) throw badPath('路径包含非法字符');
    segments.push(seg);
  }
  if (segments.length === 0) throw badPath('路径不能为空');
  const topAbs = path.resolve(top);
  const abs = path.resolve(topAbs, ...segments);
  if (!isInside(topAbs, abs) || normKey(abs) === normKey(topAbs)) throw badPath('路径超出仓库范围');

  // realpath 校验：防符号链接 / junction 逃逸。已存在则检查自身；不存在则检查最近存在祖先。
  let topReal: string;
  try { topReal = await fsp.realpath(topAbs); } catch { topReal = topAbs; }
  const checkReal = async (target: string): Promise<void> => {
    let real: string;
    try {
      real = await fsp.realpath(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw badPath('无法解析路径');
    }
    if (!isInside(topReal, real)) throw badPath('路径通过符号链接指向仓库外部');
  };
  // 检查目标本身（存在时）以及它自身路径链上的最近存在祖先。
  let probe = abs;
  for (;;) {
    let lst: fs.Stats | null = null;
    try { lst = await fsp.lstat(probe); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw badPath('无法解析路径');
    }
    if (lst) {
      // 存在（包括悬空符号链接）：realpath 必须成功且在仓库内。
      let real: string;
      try { real = await fsp.realpath(probe); } catch { throw badPath('路径指向无效的符号链接'); }
      if (!isInside(topReal, real)) throw badPath('路径通过符号链接指向仓库外部');
      if (probe === abs) {
        const realAbs = path.resolve(topAbs, path.relative(topReal, real));
        // 已存在目标自身的 realpath 已校验；再确认从 topAbs 拼出的路径仍在内。
        if (!isInside(topAbs, realAbs)) throw badPath('路径超出仓库范围');
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  // 对不存在的目标，上面已校验最近存在祖先；额外确认不存在目标路径的父链没有被 realpath 解析到仓库外（已由循环覆盖）。
  await checkReal(abs).catch(() => { throw badPath('路径超出仓库范围'); });

  return { rel: segments.join('/'), abs, top: topAbs };
}

async function readUpTo(abs: string, maxBytes: number): Promise<Buffer> {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await fh.read(buf, offset, maxBytes - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
}

export interface FileReadResult {
  path: string;
  content: string;
  size: number;
  binary: boolean;
  truncated: boolean;
}

export async function readRepoFile(top: string, rawPath: unknown): Promise<FileReadResult> {
  const target = await resolveSafeRepoPath(top, rawPath);
  let st: fs.Stats;
  try {
    st = await fsp.stat(target.abs);
  } catch {
    throw notFound('文件不存在', 'FILE_NOT_FOUND');
  }
  if (st.isDirectory()) throw badRequest('路径是目录，不能读取文件');
  if (!st.isFile()) throw badRequest('仅支持读取普通文件');
  const truncated = st.size > MAX_READ_BYTES;
  let buf: Buffer;
  try {
    buf = await readUpTo(target.abs, MAX_READ_BYTES);
  } catch {
    throw notFound('文件不存在', 'FILE_NOT_FOUND');
  }
  const binary = buf.includes(0);
  return {
    path: target.rel,
    content: binary ? '' : buf.toString('utf8'),
    size: st.size,
    binary,
    truncated,
  };
}

export interface FileWriteResult {
  path: string;
  size: number;
  created: boolean;
}

export async function writeRepoFile(top: string, rawPath: unknown, content: unknown, create = false): Promise<FileWriteResult> {
  if (typeof content !== 'string') throw badRequest('content 必须是字符串');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_WRITE_BYTES) {
    throw badRequest('文件内容超过 1MB 上限', undefined, { code: 'FILE_TOO_LARGE' });
  }
  const target = await resolveSafeRepoPath(top, rawPath);
  let existing: fs.Stats | null = null;
  try {
    existing = await fsp.stat(target.abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw badRequest('无法访问目标路径');
  }
  if (existing) {
    if (create) throw badRequest('文件已存在', undefined, { code: 'FILE_EXISTS' });
    if (existing.isDirectory()) throw badRequest('目标路径是目录，不能写入');
  }
  try {
    await fsp.mkdir(path.dirname(target.abs), { recursive: true });
  } catch {
    throw badRequest('无法创建父目录');
  }
  // 创建父目录后再校验一次目标（防父目录符号链接变化/悬空链接）。
  const check = await resolveSafeRepoPath(top, target.rel);
  try {
    await fsp.writeFile(check.abs, bytes);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EISDIR') throw badRequest('目标路径是目录，不能写入');
    throw badRequest('写入文件失败');
  }
  return { path: target.rel, size: bytes.length, created: !existing };
}

/** 列出仓库已跟踪 + 未跟踪且未被忽略的文件（git ls-files -z --cached --others --exclude-standard），上限 5000。 */
export async function listRepoFiles(top: string): Promise<string[]> {
  const r = await runGit(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { silent: true, timeoutMs: 30_000 });
  if (r.code !== 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of r.stdout.split('\0')) {
    if (!raw) continue;
    const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) continue;
    const segs = rel.split('/');
    if (segs.some((s) => s.replace(/[ .]+$/g, '').toLowerCase() === '.git')) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
    if (out.length >= MAX_LISTED_FILES) break;
  }
  return out;
}
