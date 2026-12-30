import fsp from 'node:fs/promises';
import path from 'node:path';
import { badRequest } from '../errors.ts';

/** 统一的仓库内相对路径校验（POSIX 形式）。拒绝绝对路径、盘符、UNC、..、NUL、以及 .git 元数据目录。 */
export function toRepoRelPath(input: unknown, field = 'path'): string {
  if (typeof input !== 'string') throw badRequest(`缺少参数 ${field}`);
  const raw = input;
  if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) throw badRequest(`无效的 ${field}：${raw}`);
  const s = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!s || s.startsWith('/') || s.startsWith('//') || /^[A-Za-z]:/.test(s) || s.startsWith('-')) {
    throw badRequest(`无效的 ${field}：${raw}`);
  }
  const parts = s.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) throw badRequest(`无效的 ${field}：${raw}`);
  for (const p of parts) {
    const norm = p.replace(/[ .]+$/g, '').toLowerCase();
    if (norm === '.git' || p.toLowerCase() === '.git') throw badRequest(`无效的 ${field}：${raw}`);
  }
  return parts.join('/');
}

export function absRepoPath(repo: string, relPosix: string): string {
  return path.join(repo, ...relPosix.split('/'));
}

function isInside(rootReal: string, candidateReal: string): boolean {
  const fold = (v: string) => (process.platform === 'win32' ? v.toLowerCase() : v);
  const root = fold(path.resolve(rootReal));
  const cand = fold(path.resolve(candidateReal));
  return cand === root || cand.startsWith(root + path.sep);
}

/**
 * 解析仓库内目标路径并确保它没有通过符号链接 / junction 逃出仓库根目录。
 * 目标不存在时检查最近的已存在祖先（写入新文件场景）。
 * 返回解析后的真实路径；逃逸时抛出 400。
 */
export async function assertRepoPath(repo: string, relPosix: string): Promise<{ abs: string; real: string }> {
  const abs = absRepoPath(repo, relPosix);
  let rootReal: string;
  try { rootReal = await fsp.realpath(repo); } catch { throw badRequest('仓库目录不存在'); }
  // 词法上必须仍在仓库内
  const repoAbs = path.resolve(repo);
  const candAbs = path.resolve(abs);
  if (!isInside(repoAbs, candAbs) || path.resolve(candAbs) === repoAbs) throw badRequest(`无效的路径：${relPosix}`);
  // 逐级向上找最近的已存在路径，realpath 会展开符号链接/junction/8.3 名
  let probe = abs;
  for (let i = 0; i < 64; i++) {
    try {
      const real = await fsp.realpath(probe);
      if (!isInside(rootReal, real)) throw badRequest(`路径超出仓库范围：${relPosix}`);
      if (probe === abs) return { abs, real };
      // 祖先存在但在仓库内：目标文件本身尚不存在，真实路径为 real + 剩余段
      const rest = path.relative(path.resolve(probe), candAbs).split(path.sep).filter(Boolean);
      const full = path.join(real, ...rest);
      if (!isInside(rootReal, full)) throw badRequest(`路径超出仓库范围：${relPosix}`);
      return { abs, real: full };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw e;
    }
  }
  throw badRequest(`无效的路径：${relPosix}`);
}

/** 仅做词法+真实路径安全检查，不要求存在。 */
export async function assertSafeRepoPath(repo: string, input: unknown, field = 'path'): Promise<string> {
  const rel = toRepoRelPath(input, field);
  await assertRepoPath(repo, rel);
  return rel;
}

export function isGitMetadataPath(relPosix: string): boolean {
  return relPosix.split('/').some((p) => p.replace(/[ .]+$/g, '').toLowerCase() === '.git');
}
