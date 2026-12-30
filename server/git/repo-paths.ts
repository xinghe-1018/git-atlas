import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { OperationState } from '../../shared/types.ts';

/** 规范化绝对路径。 */
export function normPath(p: string): string {
  return path.resolve(p);
}

/** 用于 Map 键：Windows 下大小写不敏感。 */
export function normKey(p: string): string {
  const x = normPath(p);
  return process.platform === 'win32' ? x.toLowerCase() : x;
}

export function samePath(a: string, b: string): boolean {
  return normKey(a) === normKey(b);
}

export function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function fileExistsSync(p: string): boolean {
  try { fs.accessSync(p); return true; } catch { return false; }
}

export interface RepoPaths {
  /** 工作树根目录（普通仓库即仓库目录；linked worktree 为 worktree 目录） */
  top: string;
  /** 本 worktree 的 git 目录（.git 或 .git/worktrees/<name>） */
  gitDir: string;
  /** 共享的 common git 目录（主仓库的 .git） */
  commonDir: string;
}

/**
 * 纯文件系统解析仓库路径（不启动 git 进程）。
 * 支持 .git 目录、.git 文件（linked worktree / submodule）以及 commondir。
 * 传入路径必须是工作树根（包含 .git 的目录），否则返回 null。
 */
export function resolveRepoPaths(p: string): RepoPaths | null {
  const top = normPath(p);
  const dotgit = path.join(top, '.git');
  let st: fs.Stats;
  try { st = fs.statSync(dotgit); } catch { return null; }
  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotgit;
  } else if (st.isFile()) {
    let raw: string;
    try { raw = fs.readFileSync(dotgit, 'utf8'); } catch { return null; }
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
    if (!m) return null;
    gitDir = path.resolve(top, m[1]);
  } else {
    return null;
  }
  let commonDir = gitDir;
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (rel) commonDir = path.resolve(gitDir, rel);
  } catch { /* 普通仓库没有 commondir */ }
  return { top, gitDir: normPath(gitDir), commonDir: normPath(commonDir) };
}

export async function pathExists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}

/** 识别进行中的 Git 操作（纯文件系统检查）。 */
export async function detectOperation(gitDir: string): Promise<OperationState | null> {
  if (await pathExists(path.join(gitDir, 'rebase-merge'))) {
    const interactive = await pathExists(path.join(gitDir, 'rebase-merge', 'interactive'));
    let step: number | undefined;
    let total: number | undefined;
    try {
      const msgnum = (await fsp.readFile(path.join(gitDir, 'rebase-merge', 'msgnum'), 'utf8')).trim();
      const end = (await fsp.readFile(path.join(gitDir, 'rebase-merge', 'end'), 'utf8')).trim();
      if (msgnum) step = Number(msgnum);
      if (end) total = Number(end);
    } catch { /* ignore */ }
    return { type: 'rebase', label: interactive ? '交互式变基进行中' : '变基进行中', step, total };
  }
  if (await pathExists(path.join(gitDir, 'rebase-apply'))) {
    const applying = await pathExists(path.join(gitDir, 'rebase-apply', 'applying'));
    return { type: applying ? 'am' : 'rebase', label: applying ? 'git am 应用补丁中' : '变基进行中' };
  }
  if (await pathExists(path.join(gitDir, 'MERGE_HEAD'))) {
    return { type: 'merge', label: '合并冲突待解决' };
  }
  if (await pathExists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return { type: 'cherry-pick', label: '拣选提交待解决' };
  }
  if (await pathExists(path.join(gitDir, 'REVERT_HEAD'))) {
    return { type: 'revert', label: '回退提交待解决' };
  }
  return null;
}
