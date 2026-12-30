import fsp from 'node:fs/promises';
import path from 'node:path';
import { firstLine, HttpError } from '../errors.ts';
import { runGit } from './exec.ts';
import { gitProxyEnv } from './proxy.ts';
import { githubAuthConfigEnv } from './github-auth.ts';

export interface LfsInfo {
  installed: boolean;
  tracked: boolean;
  attributes: string[];
  pointers: string[];
}

export interface LfsPullResult {
  ok: boolean;
  output: string;
  skipped: boolean;
}

const MAX_ATTRIBUTES = 50;
const MAX_POINTERS = 100;
const POINTER_MARKER = 'version https://git-lfs.github.com/spec/v1';

export async function isLfsInstalled(repoTop: string): Promise<boolean> {
  const r = await runGit(repoTop, ['lfs', 'version'], { silent: true, timeoutMs: 15_000 });
  return r.code === 0;
}

/** 仓库根 .gitattributes 中含 filter=lfs 的非注释行（去空白，最多 50 条）。 */
export async function readLfsAttributes(repoTop: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(repoTop, '.gitattributes'), 'utf8');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/(?:^|\s)filter=lfs(?:\s|$)/i.test(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= MAX_ATTRIBUTES) break;
  }
  return out;
}

function parsePathLines(text: string, limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const rel = line.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
    if (out.length >= limit) break;
  }
  return out;
}

export async function findLfsPointers(repoTop: string, installed: boolean): Promise<string[]> {
  if (installed) {
    const r = await runGit(repoTop, ['lfs', 'ls-files', '-n'], { silent: true, timeoutMs: 30_000 });
    if (r.code === 0) return parsePathLines(r.stdout, MAX_POINTERS);
  }
  const g = await runGit(
    repoTop,
    ['grep', '-l', '-F', '-e', POINTER_MARKER],
    { silent: true, timeoutMs: 30_000 },
  );
  if (g.code !== 0) return [];
  return parsePathLines(g.stdout, MAX_POINTERS);
}

export async function getLfsInfo(repoTop: string): Promise<LfsInfo> {
  const installed = await isLfsInstalled(repoTop);
  const attributes = await readLfsAttributes(repoTop);
  const tracked = attributes.length > 0;
  const pointers = await findLfsPointers(repoTop, installed);
  return { installed, tracked, attributes, pointers };
}

export async function pullLfs(repoTop: string): Promise<LfsPullResult> {
  const installed = await isLfsInstalled(repoTop);
  if (!installed) {
    throw new HttpError(400, '本机还没有安装 Git LFS', { code: 'LFS_NOT_INSTALLED' });
  }
  const attributes = await readLfsAttributes(repoTop);
  if (attributes.length === 0) {
    return { ok: true, output: '', skipped: true };
  }
  const r = await runGit(repoTop, ['lfs', 'pull'], {
    timeoutMs: 300_000,
    env: { GIT_TERMINAL_PROMPT: '0', ...gitProxyEnv(), ...githubAuthConfigEnv() },
  });
  if (r.code !== 0) {
    throw new HttpError(422, firstLine(r.stderr || r.stdout || 'Git LFS 拉取失败'), {
      code: 'LFS_PULL_FAILED',
      detail: r.stderr || r.stdout,
      command: r.command,
    });
  }
  const output = [r.stdout, r.stderr]
    .filter((s) => typeof s === 'string' && s.trim().length > 0)
    .join('\n')
    .trim();
  return { ok: true, output, skipped: false };
}
