import { promises as fsp, readFileSync, statSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runGit, type GitResult } from './exec.ts';

/**
 * Commit-graph 只读探测与安全 log 辅助（Phase 3 spike）。
 *
 * 绝不写仓库：本模块只做 stat/read：
 * - 不调用 `git commit-graph write`、`git config`、`git gc` 或任何写文件 API；
 * - 探测只读取 `.git/objects/info/commit-graph` 或 `.git/objects/info/commit-graphs/` 的头部与文件大小；
 * - runLogWithCommitGraph 只运行只读的 `git log`，用命令行 `-c core.commitGraph=true|false` 临时覆盖
 *   是否使用 commit-graph（进程级，不写 .git/config，也不创建/改写 graph 文件）；
 * - 返回的 hint 只是提示：present=false 时调用方应回退普通 log（或传 useCommitGraph=false）。
 * 需要生成 commit-graph 时必须由用户显式执行 `git commit-graph write --reachable`（或显式 API，本模块不提供）。
 */

export interface CommitGraphHint {
  present: boolean;
  /** 命中的路径：单文件 commit-graph，或 split 的 commit-graphs 目录。 */
  path?: string;
  /** 单文件大小，或 split 目录内全部 .graph 文件大小之和（字节）。 */
  sizeBytes?: number;
  /** 从 OIDF fanout 末尾读出的提交数（split 为各 graph 之和）；无法解析时省略。 */
  commitCount?: number;
  /** single = objects/info/commit-graph；split = objects/info/commit-graphs/commit-graph-chain。 */
  kind?: 'single' | 'split';
}

interface GitInfoPaths {
  infoDir: string;
  gitDir: string;
}

/**
 * 解析 repo 的 objects/info 目录。支持：
 * - 普通工作区 / 裸仓库 / worktree（经 resolveGitDir 轻量解析 .git 文件与 commondir）；
 * - 直接传入 gitDir（含 objects/info 或本身名为 .git）；
 * - 非仓库路径返回 null。
 */
function resolveGitInfoPaths(input: string): GitInfoPaths | null {
  const resolved = path.resolve(input);
  const candidates: string[] = [];

  // 传 repo 根目录：解析 .git（目录、gitfile、或裸仓库的 objects/info）。
  const dotGit = path.join(resolved, '.git');
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      candidates.push(dotGit);
    } else if (st.isFile()) {
      try {
        const text = readFileSync(dotGit, 'utf8');
        const m = /^gitdir:\s*(.+)$/m.exec(text);
        if (m && m[1]) candidates.push(path.resolve(resolved, m[1].trim()));
      } catch { /* ignore */ }
    }
  } catch { /* no .git */ }

  // 裸仓库或本身就是 gitDir。
  if (isDirSync(path.join(resolved, 'objects', 'info'))) candidates.push(resolved);
  if (isDirSync(path.join(resolved, 'info')) && path.basename(resolved) === '.git') candidates.push(resolved);
  // 传 objects 目录。
  if (path.basename(resolved) === 'objects' && isDirSync(path.join(resolved, 'info'))) {
    candidates.push(path.dirname(resolved));
  }

  for (const gitDir of candidates) {
    // worktree: commondir 指向共享 git dir（commit-graph 存在 commonDir/objects/info）。
    let commonDir = gitDir;
    try {
      const cd = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (cd) commonDir = path.resolve(gitDir, cd);
    } catch { /* not a worktree */ }
    for (const dir of [commonDir, gitDir]) {
      const infoDir = path.join(dir, 'objects', 'info');
      if (isDirSync(infoDir)) return { infoDir, gitDir: dir };
    }
  }
  return null;
}

function isDirSync(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function isFileSync(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

/** 从 commit-graph 文件头读取 OIDF fanout[255]（可达提交总数）；失败返回 null。 */
function readCommitCountFromGraph(buf: Buffer): number | null {
  if (buf.length < 8) return null;
  if (buf.toString('ascii', 0, 4) !== 'CGPH') return null;
  const numChunks = buf[6]!;
  let pos = 8;
  for (let i = 0; i < numChunks; i += 1, pos += 12) {
    if (pos + 12 > buf.length) return null;
    const chunkId = buf.toString('ascii', pos, pos + 4);
    const offset = Number(buf.readBigUInt64BE(pos + 4));
    if (chunkId === 'OIDF') {
      if (!Number.isSafeInteger(offset) || offset + 1024 > buf.length) return null;
      return buf.readUInt32BE(offset + 255 * 4);
    }
  }
  return null;
}

function inspectInfoDirSync(infoDir: string): CommitGraphHint {
  const single = path.join(infoDir, 'commit-graph');
  const splitDir = path.join(infoDir, 'commit-graphs');
  const chain = path.join(splitDir, 'commit-graph-chain');

  if (isFileSync(chain)) {
    try {
      const files = readdirSync(splitDir).filter((n) => /\.graph$/i.test(n)).sort();
      let sizeBytes = 0;
      let count: number | null = 0;
      for (const name of files) {
        const p = path.join(splitDir, name);
        try {
          const st = statSync(p);
          if (!st.isFile()) continue;
          sizeBytes += st.size;
          const n = readCommitCountFromGraph(readFileSync(p));
          if (n === null) count = null;
          else if (count !== null) count += n;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') count = null;
        }
      }
      const hint: CommitGraphHint = { present: true, path: splitDir, kind: 'split', sizeBytes };
      if (count !== null) hint.commitCount = count;
      return hint;
    } catch {
      return { present: true, path: splitDir, kind: 'split' };
    }
  }

  if (isFileSync(single)) {
    try {
      const st = statSync(single);
      const hint: CommitGraphHint = { present: true, path: single, kind: 'single', sizeBytes: st.size };
      const n = readCommitCountFromGraph(readFileSync(single));
      if (n !== null) hint.commitCount = n;
      return hint;
    } catch {
      return { present: true, path: single, kind: 'single' };
    }
  }

  return { present: false };
}

/**
 * 异步只读探测仓库是否已有 commit-graph。
 * 不存在返回 {present:false}；解析头部失败仍返回 present:true（只是不带 commitCount）。
 */
export async function detectCommitGraph(repoPath: string): Promise<CommitGraphHint> {
  const paths = resolveGitInfoPaths(repoPath);
  if (!paths) return { present: false };
  const single = path.join(paths.infoDir, 'commit-graph');
  const splitDir = path.join(paths.infoDir, 'commit-graphs');
  const chain = path.join(splitDir, 'commit-graph-chain');
  try {
    await fsp.access(chain);
  } catch {
    try {
      const st = await fsp.stat(single);
      if (!st.isFile()) return { present: false };
      const hint: CommitGraphHint = { present: true, path: single, kind: 'single', sizeBytes: st.size };
      try {
        const buf = await fsp.readFile(single);
        const n = readCommitCountFromGraph(buf);
        if (n !== null) hint.commitCount = n;
      } catch { /* ignore unreadable header */ }
      return hint;
    } catch {
      return { present: false };
    }
  }
  try {
    const names = (await fsp.readdir(splitDir)).filter((n) => /\.graph$/i.test(n)).sort();
    let sizeBytes = 0;
    let count: number | null = 0;
    for (const name of names) {
      try {
        const buf = await fsp.readFile(path.join(splitDir, name));
        sizeBytes += buf.length;
        const n = readCommitCountFromGraph(buf);
        if (n === null) count = null;
        else if (count !== null) count += n;
      } catch { count = null; }
    }
    const hint: CommitGraphHint = { present: true, path: splitDir, kind: 'split', sizeBytes };
    if (count !== null) hint.commitCount = count;
    return hint;
  } catch {
    return { present: true, path: splitDir, kind: 'split' };
  }
}

/** 同步版本（供同步调用方/测试使用），行为同 detectCommitGraph。 */
export function detectCommitGraphSync(repoPath: string): CommitGraphHint {
  const paths = resolveGitInfoPaths(repoPath);
  if (!paths) return { present: false };
  return inspectInfoDirSync(paths.infoDir);
}

export type CommitGraphLogMode = 'auto' | 'on' | 'off';

export interface CommitGraphLogOptions {
  /**
   * auto（默认）= 不传 core.commitGraph，沿用仓库现有配置；
   * on = -c core.commitGraph=true（有 graph 则用，没有 git 自动忽略）；
   * off = -c core.commitGraph=false（强制不用 graph）。
   * boolean 兼容：true 等同 on，false 等同 off。
   */
  useCommitGraph?: boolean | CommitGraphLogMode;
  timeoutMs?: number;
  silent?: boolean;
}

/**
 * 生成安全的只读 log 参数：只在 git 子命令前注入进程级 `-c core.commitGraph=...`，
 * 不触碰 .git/config，不写 graph 文件。auto 时不注入。
 */
export function buildCommitGraphLogArgs(logArgs: string[], useCommitGraph: boolean | CommitGraphLogMode = 'auto'): string[] {
  const mode: CommitGraphLogMode = useCommitGraph === true ? 'on' : useCommitGraph === false ? 'off' : useCommitGraph;
  const base = ['log', ...logArgs];
  if (mode === 'auto') return base;
  // 同时禁用 auto-maintenance / 任何隐式写操作，确保只读。
  return ['-c', 'core.commitGraph=' + (mode === 'on' ? 'true' : 'false'), '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...base];
}

/**
 * 运行只读 git log，按需强制启用/禁用 commit-graph。
 * - 只调用 git log；不运行 commit-graph write、不改 config、不写任何文件；
 * - 若仓库无 commit-graph 且 mode=on，git 自动忽略该设置，不报错；
 * - 返回原始 GitResult（caller 自行解析 stdout）。
 */
export async function runLogWithCommitGraph(
  repoPath: string,
  logArgs: string[],
  opts: CommitGraphLogOptions = {},
): Promise<GitResult> {
  const args = buildCommitGraphLogArgs(logArgs, opts.useCommitGraph ?? 'auto');
  return runGit(repoPath, args, {
    timeoutMs: opts.timeoutMs,
    silent: opts.silent ?? true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

/** 测试/诊断辅助：git 是否支持 commit-graph 子命令（只跑 --help 探测，不写仓库）。 */
export async function gitSupportsCommitGraph(): Promise<boolean> {
  try {
    const r = await runGit(os.tmpdir(), ['commit-graph', '--help'], { timeoutMs: 3000, silent: true });
    return r.code === 0 || /commit-graph/i.test(r.stdout + r.stderr);
  } catch {
    return false;
  }
}
