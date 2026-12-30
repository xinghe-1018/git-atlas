import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ScanError, ScanMode, ScannedRepo, ScanStopReason } from '../../shared/types.ts';
import { HttpError } from '../errors.ts';

/** 单次扫描预算：进入并探测的目录数、硬截止毫秒、仓库数。 */
export interface ScanLimits { maxDirs: number; maxMs: number; maxRepos: number }

/** quick 模式的默认预算；保留该名字供既有导入使用。full 请读 SCAN_LIMITS_BY_MODE.full。 */
export const SCAN_LIMITS: ScanLimits = { maxDirs: 8000, maxMs: 4000, maxRepos: 1000 };

/** 按模式区分的默认预算（lead 2026-12-30 指令：full 放宽到 30000 / 15000ms / 2000）。 */
export const SCAN_LIMITS_BY_MODE: Record<ScanMode, ScanLimits> = {
  quick: { ...SCAN_LIMITS },
  full: { maxDirs: 30000, maxMs: 15000, maxRepos: 2000 },
};

export const SCAN_DEPTH: Record<ScanMode, number> = { quick: 3, full: 5 };
export const MAX_SCAN_DEPTH = 6;
/** 全盘扫描（scope='all'）的预算与深度上限：覆盖整台电脑的所有磁盘。 */
export const SCAN_LIMITS_ALL: ScanLimits = { maxDirs: 300000, maxMs: 120000, maxRepos: 5000 };
export const MAX_SCAN_DEPTH_ALL = 8;
export const MAX_SCAN_ROOTS = 8;
export const MAX_SCAN_ERRORS = 20;

/** .git 文件（gitfile）与 HEAD 的读取上限，防止恶意超大文件拖垮扫描。 */
export const GITFILE_MAX_BYTES = 4096;
export const HEAD_MAX_BYTES = 1024;

/** 不下探的子目录名（隐藏目录另由 '.' 前缀过滤；root 自身豁免）。 */
export const IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', '.venv', 'venv',
  '__pycache__', '.tox', '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.next', '.nuxt', '.output', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  '.gradle', '.m2', '.idea', '.vscode', 'vendor', 'target', 'dist', 'build', 'out',
  'coverage', 'bin', 'obj', '.bundle', '.yarn', '.pnpm-store',
  'AppData', '$Recycle.Bin', 'System Volume Information', 'Windows',
  'Program Files', 'Program Files (x86)', 'ProgramData', 'PerfLogs', 'Recovery',
  '$WinREAgent', 'MSOCache', 'Config.Msi', 'OneDriveTemp', '$Windows.~BT',
  '$Windows.~WS', 'Library', 'Applications', 'System', 'Volumes', '.Trash',
  'proc', 'sys', 'dev', 'run', 'snap',
]);

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const IGNORED_LOOKUP: ReadonlySet<string> = CASE_INSENSITIVE_FS
  ? new Set([...IGNORED_DIR_NAMES].map((n) => n.toLowerCase()))
  : IGNORED_DIR_NAMES;

// Windows 系统目录按“路径段”匹配（任意盘符、任意深度都拒绝）。
const SYSTEM_DIR_NAMES_WIN: ReadonlySet<string> = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'appdata',
  '$recycle.bin', 'system volume information', 'perflogs', 'recovery',
  '$winreagent', 'msocache', 'config.msi',
]);

const DARWIN_SYSTEM_DIRS = ['/System', '/Library', '/Applications', '/Volumes', '/private', '/usr', '/bin', '/sbin', '/etc', '/var'];
const LINUX_SYSTEM_DIRS = ['/proc', '/sys', '/dev', '/run', '/snap', '/usr', '/bin', '/sbin', '/etc', '/lib', '/boot', '/root'];

/**
 * 枚举本机所有可扫描的磁盘根（全盘扫描专用，不走 validateScanRoot 的“拒绝盘符根”规则）。
 * Windows：C:..Z: 中存在且可读的盘符；类 Unix：['/']。纯 fs，不调用子进程。
 */
export function listMachineRoots(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const roots: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      const st = fs.statSync(root);
      if (st.isDirectory()) roots.push(root);
    } catch { /* 盘符不存在或无权限 */ }
  }
  return roots;
}

function normForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameDir(a: string, b: string): boolean {
  return normForCompare(a) === normForCompare(b);
}

/** UNC 共享路径或设备路径（\\\\server、\\\\?\\、\\\\.\\、//server）。 */
function isUncOrDevicePath(p: string): boolean {
  return /^(?:\\\\|\/\/)/.test(p);
}

function systemDirReason(p: string): string | null {
  if (process.platform === 'win32') {
    const segs = path.resolve(p).toLowerCase().split(/[\\/]+/).filter(Boolean);
    for (const seg of segs) {
      if (SYSTEM_DIR_NAMES_WIN.has(seg)) return `不允许扫描系统目录（${seg}）`;
    }
    return null;
  }
  const prefixes = process.platform === 'darwin' ? DARWIN_SYSTEM_DIRS : LINUX_SYSTEM_DIRS;
  const resolved = path.resolve(p);
  for (const sys of prefixes) {
    if (resolved === sys || resolved.startsWith(sys + '/')) return `不允许扫描系统目录（${sys}）`;
  }
  return null;
}

/** 盘符根 / POSIX 根目录。 */
function isFsRoot(p: string): boolean {
  const resolved = path.resolve(p);
  return resolved === path.parse(resolved).root;
}

function scanRootError(code: 'BAD_ROOT' | 'ROOT_NOT_ALLOWED', message: string): HttpError {
  return new HttpError(400, message, { code });
}

/**
 * 校验并规范化一个扫描根目录（同步、纯 fs、零 git）。
 * 抛 HttpError(400)：非字符串/空白/相对路径/不存在/不是目录 → BAD_ROOT；
 * UNC、设备路径、盘符根、系统目录或指向系统目录的链接 → ROOT_NOT_ALLOWED。
 */
export function validateScanRoot(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw scanRootError('BAD_ROOT', '扫描根必须是非空字符串');
  }
  if (raw.includes('\0')) {
    throw scanRootError('BAD_ROOT', '扫描根包含非法字符');
  }
  // 网络/设备路径必须先拒绝，避免 stat 触发 SMB/设备访问。
  if (isUncOrDevicePath(raw)) {
    throw scanRootError('ROOT_NOT_ALLOWED', '不支持扫描网络路径或设备路径');
  }
  if (!path.isAbsolute(raw)) {
    throw scanRootError('BAD_ROOT', '扫描根必须是绝对路径');
  }
  const p = path.resolve(raw);
  if (isUncOrDevicePath(p)) {
    throw scanRootError('ROOT_NOT_ALLOWED', '不支持扫描网络路径或设备路径');
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw scanRootError('BAD_ROOT', '扫描根不存在或无法访问');
  }
  if (!st.isDirectory()) {
    throw scanRootError('BAD_ROOT', '扫描根不是目录');
  }
  if (isFsRoot(p)) {
    throw scanRootError('ROOT_NOT_ALLOWED', '不允许扫描磁盘根目录');
  }
  const sysReason = systemDirReason(p);
  if (sysReason) throw scanRootError('ROOT_NOT_ALLOWED', sysReason);
  // 根目录本身可能是 junction/symlink：解析真实路径，防止绕道进入系统目录。
  let real: string | null = null;
  try { real = fs.realpathSync(p); } catch { real = null; }
  if (real) {
    const rp = path.resolve(real);
    if (isUncOrDevicePath(real)) {
      throw scanRootError('ROOT_NOT_ALLOWED', '不支持扫描网络路径或设备路径');
    }
    if (isFsRoot(rp)) {
      throw scanRootError('ROOT_NOT_ALLOWED', '不允许扫描磁盘根目录');
    }
    const realReason = systemDirReason(rp);
    if (realReason) throw scanRootError('ROOT_NOT_ALLOWED', realReason);
  }
  return p;
}

export interface RepoProbe {
  kind: 'worktree' | 'bare';
  path: string;
  gitDir: string;
  commonDir: string;
  mtimeMs: number;
}

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code ? code : 'FS_ERROR';
}

async function safeLstat(p: string): Promise<fs.Stats | null> {
  try { return await fsp.lstat(p); } catch { return null; }
}

async function isDirFollow(p: string): Promise<boolean> {
  try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
}

/** 读取小文件（最多 maxBytes+1 字节；超限返回 null）；不跟随最终符号链接。 */
async function readSmallFile(p: string, maxBytes: number): Promise<Buffer | null> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(p, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const { bytesRead } = await fh.read(buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) return null;
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
  }
}

/** HEAD 必须是普通文件，且为 `ref: <refname>` 或 40/64 位十六进制对象 id。 */
async function hasValidHead(gitDir: string): Promise<boolean> {
  const headPath = path.join(gitDir, 'HEAD');
  const lst = await safeLstat(headPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  const buf = await readSmallFile(headPath, HEAD_MAX_BYTES);
  if (!buf || buf.includes(0)) return false;
  let text: string;
  try { text = buf.toString('utf8'); } catch { return false; }
  text = text.replace(/^\uFEFF/, '');
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? '').trim();
  if (!firstLine) return false;
  if (/^ref:\s+\S+$/.test(firstLine) || /^ref:\s+\S+\s/.test(firstLine)) return true;
  if (/^[0-9a-fA-F]{40}$/.test(firstLine) || /^[0-9a-fA-F]{64}$/.test(firstLine)) return true;
  return false;
}

async function validGitDirMarkers(gitDir: string, commonDir: string): Promise<boolean> {
  if (!(await hasValidHead(gitDir))) return false;
  const [objectsOk, refsOk] = await Promise.all([
    isDirFollow(path.join(commonDir, 'objects')),
    isDirFollow(path.join(commonDir, 'refs')),
  ]);
  return objectsOk && refsOk;
}

async function probeBare(dir: string): Promise<RepoProbe | null> {
  if (!(await hasValidHead(dir))) return null;
  const [objectsOk, refsOk] = await Promise.all([
    isDirFollow(path.join(dir, 'objects')),
    isDirFollow(path.join(dir, 'refs')),
  ]);
  if (!objectsOk || !refsOk) return null;
  let mtimeMs = 0;
  try { mtimeMs = (await fsp.stat(dir)).mtimeMs; } catch { /* 0 */ }
  const p = path.resolve(dir);
  return { kind: 'bare', path: p, gitDir: p, commonDir: p, mtimeMs };
}

/**
 * 纯 fs 探测一个目录是否为 Git 仓库（不启动 git、不读仓库对象/配置内容）。
 * 支持：普通 .git 目录、.git gitfile（linked worktree / submodule，含 commondir）、bare 布局。
 * .git 或 gitdir 目标为符号链接/junction 时拒绝（不跟随）。
 */
export async function probeRepoDir(dir: string): Promise<RepoProbe | null> {
  const top = path.resolve(dir);
  const dotgit = path.join(top, '.git');
  const dotStat = await safeLstat(dotgit);
  if (dotStat) {
    if (dotStat.isSymbolicLink()) return null;
    let gitDir: string;
    if (dotStat.isDirectory()) {
      gitDir = dotgit;
    } else if (dotStat.isFile()) {
      const raw = await readSmallFile(dotgit, GITFILE_MAX_BYTES);
      if (!raw || raw.includes(0)) return null;
      const firstLine = (raw.toString('utf8').split(/\r?\n/, 1)[0] ?? '').trim();
      const m = /^gitdir:\s*(.+)$/.exec(firstLine);
      if (!m) return null;
      const targetRaw = m[1].trim();
      if (!targetRaw || isUncOrDevicePath(targetRaw)) return null;
      const target = path.resolve(top, targetRaw);
      if (isUncOrDevicePath(target)) return null;
      const tst = await safeLstat(target);
      if (!tst || tst.isSymbolicLink() || !tst.isDirectory()) return null;
      gitDir = target;
    } else {
      return null;
    }
    let commonDir = gitDir;
    const commonDirPath = path.join(gitDir, 'commondir');
    const cdStat = await safeLstat(commonDirPath);
    if (cdStat) {
      if (cdStat.isSymbolicLink() || !cdStat.isFile()) return null;
      const rawCd = await readSmallFile(commonDirPath, GITFILE_MAX_BYTES);
      if (!rawCd || rawCd.includes(0)) return null;
      const rel = rawCd.toString('utf8').trim();
      if (rel) {
        if (isUncOrDevicePath(rel)) return null;
        const resolved = path.resolve(gitDir, rel);
        if (isUncOrDevicePath(resolved)) return null;
        const rst = await safeLstat(resolved);
        if (!rst || rst.isSymbolicLink() || !rst.isDirectory()) return null;
        commonDir = resolved;
      }
    }
    if (!(await validGitDirMarkers(gitDir, commonDir))) return null;
    let dirM = 0, headM = 0, indexM = 0;
    try { dirM = (await fsp.stat(top)).mtimeMs; } catch { /* 0 */ }
    try { headM = (await fsp.stat(path.join(gitDir, 'HEAD'))).mtimeMs; } catch { /* 0 */ }
    try { indexM = (await fsp.stat(path.join(gitDir, 'index'))).mtimeMs; } catch { /* 0 */ }
    return {
      kind: 'worktree',
      path: top,
      gitDir: path.resolve(gitDir),
      commonDir: path.resolve(commonDir),
      mtimeMs: Math.max(dirM, headM, indexM),
    };
  }
  // 没有 .git：尝试 bare 布局（HEAD 普通文件 + objects/ + refs/ 目录）。
  return probeBare(top);
}

export interface ScanRunOptions {
  roots: string[];
  depth?: number;
  mode: ScanMode;
  /** quick 模式下“根为 home 且本身是仓库时仍下探”的判定基准；默认 os.homedir()。 */
  homeDir?: string;
  limits?: Partial<ScanLimits>;
  /** 深度上限覆盖（默认 MAX_SCAN_DEPTH）；全盘扫描可放宽到 MAX_SCAN_DEPTH_ALL。 */
  maxDepthLimit?: number;
  signal: AbortSignal;
  now?: () => number;
  onUpdate?: (p: { repos: ScannedRepo[]; visitedDirs: number; skipped: number }) => void;
}

export interface RawScanResult {
  repos: ScannedRepo[];
  visitedDirs: number;
  skipped: number;
  complete: boolean;
  truncated: boolean;
  stoppedBy?: ScanStopReason;
  errors: ScanError[];
}

interface QueueItem { dir: string; depth: number; root: string }

/**
 * 零 git 本地仓库扫描器：确定性 BFS + 忽略名单 + 符号链接/junction 不跟随 + 预算/取消。
 * 不写注册表、不读仓库对象/配置/远端、不启动子进程。
 */
export class LocalRepoScanner {
  async scan(opts: ScanRunOptions): Promise<RawScanResult> {
    const now = opts.now ?? (() => Date.now());
    const signal = opts.signal;
    const repos: ScannedRepo[] = [];
    const errors: ScanError[] = [];
    const seenRepoKeys = new Set<string>();
    let visitedDirs = 0;
    let skipped = 0;

    const finish = (stoppedBy: ScanStopReason | undefined): RawScanResult => {
      const cancelled = stoppedBy === 'cancelled';
      const budgetStop = stoppedBy === 'maxDirs' || stoppedBy === 'maxMs' || stoppedBy === 'maxRepos';
      return {
        repos,
        visitedDirs,
        skipped,
        complete: stoppedBy === undefined,
        truncated: cancelled || budgetStop,
        ...(stoppedBy ? { stoppedBy } : {}),
        errors,
      };
    };

    if (signal.aborted) return finish('cancelled');

    const mode: ScanMode = opts.mode === 'full' ? 'full' : 'quick';
    const baseLimits = SCAN_LIMITS_BY_MODE[mode];
    const limits: ScanLimits = { ...baseLimits, ...(opts.limits ?? {}) };
    let requestedDepth: number;
    if (typeof opts.depth === 'number' && Number.isFinite(opts.depth)) {
      requestedDepth = Math.trunc(opts.depth);
    } else {
      requestedDepth = SCAN_DEPTH[mode];
    }
    const depthLimit = Math.max(MAX_SCAN_DEPTH, Math.min(MAX_SCAN_DEPTH_ALL, opts.maxDepthLimit ?? MAX_SCAN_DEPTH));
    const maxDepth = Math.max(0, Math.min(depthLimit, requestedDepth));
    const home = path.resolve(opts.homeDir ?? os.homedir());
    const rootPaths = (Array.isArray(opts.roots) ? opts.roots : [])
      .filter((r): r is string => typeof r === 'string' && r.trim() !== '')
      .map((r) => path.resolve(r));
    const queue: QueueItem[] = rootPaths.map((root) => ({ dir: root, depth: 0, root }));
    let head = 0;

    const startedAt = now();
    let lastYieldAt = Date.now();
    let sinceYield = 0;
    let lastUpdateAt = -Infinity;

    const pushError = (p: string, err: unknown): void => {
      if (errors.length >= MAX_SCAN_ERRORS) return;
      errors.push({ path: p, message: errnoCode(err) });
    };

    let stoppedBy: ScanStopReason | undefined;
    while (head < queue.length) {
      if (signal.aborted) { stoppedBy = 'cancelled'; break; }
      if (now() - startedAt > limits.maxMs) { stoppedBy = 'maxMs'; break; }
      if (visitedDirs >= limits.maxDirs) { stoppedBy = 'maxDirs'; break; }
      if (repos.length >= limits.maxRepos) { stoppedBy = 'maxRepos'; break; }

      const item = queue[head++]!;
      visitedDirs += 1;

      let probe: RepoProbe | null = null;
      try {
        probe = await probeRepoDir(item.dir);
      } catch {
        probe = null;
      }
      if (probe) {
        const key = normForCompare(probe.path);
        if (!seenRepoKeys.has(key)) {
          seenRepoKeys.add(key);
          repos.push({
            path: probe.path,
            name: path.basename(probe.path) || probe.path,
            root: item.root,
            mtimeMs: probe.mtimeMs,
            kind: probe.kind,
          });
        }
      }

      let canDescend = item.depth < maxDepth;
      if (probe?.kind === 'bare') canDescend = false;
      if (probe?.kind === 'worktree' && mode === 'quick') {
        const homeRootException = item.depth === 0 && sameDir(item.dir, home);
        if (!homeRootException) canDescend = false;
      }

      if (canDescend) {
        let entries: fs.Dirent[] | null = null;
        try {
          entries = await fsp.readdir(item.dir, { withFileTypes: true });
        } catch (err) {
          pushError(item.dir, err);
        }
        if (entries) {
          entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
          for (const entry of entries) {
            const name = entry.name;
            if (name.startsWith('.')) { skipped += 1; continue; }
            const lookupName = CASE_INSENSITIVE_FS ? name.toLowerCase() : name;
            if (IGNORED_LOOKUP.has(lookupName)) { skipped += 1; continue; }
            const child = path.join(item.dir, name);
            let isLink = entry.isSymbolicLink();
            let isDir = entry.isDirectory();
            if (!isLink && !isDir) {
              if (entry.isFile()) continue;
              // 未知 Dirent 类型：用 lstat 判定；任何链接/非目录都不入队。
              const st = await safeLstat(child);
              if (!st) continue;
              isLink = st.isSymbolicLink();
              isDir = st.isDirectory();
            } else if (!isLink && isDir) {
              // lstat 兜底：防止某些文件系统把 junction 报成目录。
              const st = await safeLstat(child);
              if (!st) continue;
              isLink = st.isSymbolicLink();
              isDir = st.isDirectory();
            }
            if (isLink) { skipped += 1; continue; }
            if (!isDir) continue;
            queue.push({ dir: child, depth: item.depth + 1, root: item.root });
          }
        }
      }

      // 每 16 个目录或 10ms 让出事件循环，让 HTTP/取消/轮询能推进。
      sinceYield += 1;
      const realNow = Date.now();
      if (sinceYield >= 16 || realNow - lastYieldAt >= 10) {
        sinceYield = 0;
        lastYieldAt = realNow;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      if (opts.onUpdate) {
        const updateNow = Date.now();
        if (visitedDirs === 1 || updateNow - lastUpdateAt >= 40) {
          lastUpdateAt = updateNow;
          opts.onUpdate({ repos: [...repos], visitedDirs, skipped });
        }
      }
    }

    if (signal.aborted) stoppedBy = 'cancelled';
    return finish(stoppedBy);
  }
}
