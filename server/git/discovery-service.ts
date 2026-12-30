import { randomUUID } from 'node:crypto';
import { HttpError, badRequest, conflict } from '../errors.ts';
import { normKey, normPath } from './repo-paths.ts';
import {
  MAX_SCAN_DEPTH, MAX_SCAN_DEPTH_ALL, MAX_SCAN_ERRORS, LocalRepoScanner, SCAN_DEPTH,
  SCAN_LIMITS_ALL, listMachineRoots,
} from './scanner.ts';
import type { RawScanResult, ScanRunOptions } from './scanner.ts';
import type { RepoCatalog } from './catalog.ts';
import type { ScanError, ScanMode, ScanScope, ScanState } from '../../shared/types.ts';

export interface ScannerLike {
  scan(opts: ScanRunOptions): Promise<RawScanResult>;
}

export interface RepoDiscoveryOptions {
  catalog: RepoCatalog;
  scanner?: ScannerLike;
  now?: () => number;
  homeDir?: string;
  /** 全盘扫描用：返回本机所有磁盘根；默认 listMachineRoots()。 */
  machineRoots?: () => string[];
  defaultWaitMs?: number;
  retentionMs?: number;
  maxTerminal?: number;
}

interface Job {
  id: string;
  key: string;
  roots: string[];
  scope: ScanScope;
  mode: ScanMode;
  depth: number;
  state: ScanState;
  abort: AbortController;
  startedAt: number;
  terminalAt: number | null;
  cancelled: boolean;
  done: Promise<void>;
}

const DEFAULT_WAIT_MS = 1200;
const MAX_WAIT_MS = 10000;
const DEFAULT_RETENTION_MS = 10 * 60_000;
const DEFAULT_MAX_TERMINAL = 5;

function parseScope(raw: unknown): ScanScope {
  if (raw === undefined) return 'roots';
  if (raw === 'roots' || raw === 'all') return raw;
  throw badRequest('scope 必须是 roots 或 all');
}

function shortError(err: unknown): string {
  if (err instanceof Error) {
    const line = err.message.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || err.name || '扫描失败';
    return line.slice(0, 300);
  }
  return '扫描失败';
}

function parseMode(raw: unknown): ScanMode {
  if (raw === undefined) return 'quick';
  if (raw === 'quick' || raw === 'full') return raw;
  throw badRequest('mode 必须是 quick 或 full');
}

function parseDepth(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > max) {
    throw badRequest(`depth 必须是 0..${max} 的整数`);
  }
  return raw;
}

function parseWaitMs(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw badRequest('waitMs 必须是有限数字');
  return Math.min(MAX_WAIT_MS, Math.max(0, raw));
}

function parseBody(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('扫描参数格式无效');
  return input as Record<string, unknown>;
}

function normPathLike(p: string): string {
  return normPath(p);
}

function cloneState(job: Job, elapsedMs: number): ScanState {
  const s = job.state;
  const out: ScanState = {
    scanId: s.scanId,
    status: s.status,
    ...(s.scope !== undefined ? { scope: s.scope } : {}),
    roots: [...s.roots],
    repos: s.repos.map((r) => ({ ...r })),
    visitedDirs: s.visitedDirs,
    skipped: s.skipped,
    complete: s.complete,
    truncated: s.truncated,
    errors: s.errors.map((e) => ({ ...e })),
    elapsedMs,
    scannedAt: s.scannedAt,
    added: s.added,
  };
  if (s.stoppedBy !== undefined) out.stoppedBy = s.stoppedBy;
  return out;
}

/**
 * 扫描任务生命周期：校验/合并、单活动作业、等待、轮询、取消、终态保留（5 个 / 10 分钟）。
 * 实际遍历由注入的 scanner（默认 LocalRepoScanner）完成；合并与 lastScan 只在 done 非致命时发生。
 */
export class RepoDiscoveryService {
  private readonly catalog: RepoCatalog;
  private readonly scanner: ScannerLike;
  private readonly now: () => number;
  private readonly homeDir?: string;
  private readonly machineRoots: () => string[];
  private readonly defaultWaitMs: number;
  private readonly retentionMs: number;
  private readonly maxTerminal: number;
  private readonly jobs = new Map<string, Job>();
  private terminalIds: string[] = [];
  private active: Job | null = null;

  constructor(opts: RepoDiscoveryOptions) {
    this.catalog = opts.catalog;
    this.scanner = opts.scanner ?? new LocalRepoScanner();
    this.now = opts.now ?? (() => Date.now());
    this.homeDir = opts.homeDir;
    this.machineRoots = opts.machineRoots ?? listMachineRoots;
    this.defaultWaitMs = opts.defaultWaitMs ?? DEFAULT_WAIT_MS;
    this.retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxTerminal = opts.maxTerminal ?? DEFAULT_MAX_TERMINAL;
  }

  get activeScanId(): string | null {
    return this.active && this.active.state.status === 'running' ? this.active.id : null;
  }

  async start(input: unknown): Promise<ScanState> {
    const body = parseBody(input);
    const scope = parseScope(body.scope);
    const waitMs = parseWaitMs(body.waitMs, this.defaultWaitMs);
    const rawRoots = body.roots;
    const explicit = !(rawRoots === undefined || (Array.isArray(rawRoots) && rawRoots.length === 0));
    if (scope === 'all' && explicit) throw badRequest('全盘扫描不需要指定 roots');

    const mode: ScanMode = scope === 'all' ? 'full' : parseMode(body.mode);
    const maxDepth = scope === 'all' ? MAX_SCAN_DEPTH_ALL : MAX_SCAN_DEPTH;
    const depth = parseDepth(body.depth, scope === 'all' ? MAX_SCAN_DEPTH_ALL : SCAN_DEPTH[mode], maxDepth);
    let roots: string[];
    if (scope === 'all') {
      roots = this.machineRoots().map((r) => normPathLike(r));
      if (roots.length === 0) throw badRequest('没有可用的磁盘');
    } else {
      // 先只校验+合并得到 roots/key，不做写盘；占用检查通过后才持久化 roots（409/参数错误无副作用）。
      roots = explicit ? this.catalog.previewScanRoots(rawRoots) : this.catalog.effectiveRoots();
      if (roots.length === 0) throw badRequest('没有可用的扫描根目录');
    }

    const key = `${scope}|${mode}|${depth}|${roots.map((r) => normKey(r)).sort().join('|')}`;
    const active = this.active;
    if (active && active.state.status === 'running') {
      if (active.key === key) return { ...this.snapshot(active), reused: true };
      throw conflict('已有扫描进行中', 'SCAN_BUSY', { scanId: active.id });
    }

    if (scope !== 'all') {
      roots = explicit ? this.catalog.addScanRoots(rawRoots) : this.catalog.ensureScanRoots();
      if (roots.length === 0) throw badRequest('没有可用的扫描根目录');
    }

    const id = `scan_${randomUUID()}`;
    const startedAt = this.now();
    const state: ScanState = {
      scanId: id,
      status: 'running',
      scope,
      roots: [...roots],
      repos: [],
      visitedDirs: 0,
      skipped: 0,
      complete: false,
      truncated: false,
      errors: [],
      elapsedMs: 0,
      scannedAt: null,
      added: 0,
    };
    const job: Job = {
      id, key, roots: [...roots], scope, mode, depth, state,
      abort: new AbortController(), startedAt, terminalAt: null, cancelled: false, done: Promise.resolve(),
    };
    this.jobs.set(id, job);
    this.active = job;
    job.done = this.run(job);
    await this.waitFor(job, waitMs);
    return this.snapshot(job);
  }

  /** GET：运行中或保留期内的终态；未知/过期 → 404 SCAN_NOT_FOUND。 */
  get(scanId: string): ScanState {
    const job = this.find(scanId);
    return this.snapshot(job);
  }

  /** DELETE：活动作业立即取消（不合并/不写 lastScan）；终态作业原样返回。未知/过期 → 404。 */
  cancel(scanId: string): ScanState {
    const job = this.find(scanId);
    if (job.state.status !== 'running') return this.snapshot(job);
    const now = this.now();
    job.cancelled = true;
    job.abort.abort();
    job.state.status = 'cancelled';
    job.state.complete = false;
    job.state.truncated = true;
    job.state.stoppedBy = 'cancelled';
    job.state.scannedAt = null;
    job.state.added = 0;
    job.state.elapsedMs = Math.max(0, now - job.startedAt);
    job.terminalAt = now;
    this.registerTerminal(job);
    this.cleanupActive(job);
    this.prune(now);
    return this.snapshot(job);
  }

  /** 取消当前活动作业并丢弃作业表（测试/关闭用）。 */
  dispose(): void {
    const active = this.active;
    if (active) {
      active.cancelled = true;
      active.abort.abort();
    }
    this.active = null;
  }

  // ---------- internals ----------
  private snapshot(job: Job, reused?: boolean): ScanState {
    const elapsed = job.terminalAt !== null ? job.state.elapsedMs : Math.max(0, this.now() - job.startedAt);
    const out = cloneState(job, elapsed);
    if (reused) out.reused = true;
    return out;
  }

  private find(scanId: string): Job {
    const job = typeof scanId === 'string' ? this.jobs.get(scanId) : undefined;
    if (!job) throw new HttpError(404, '扫描任务不存在', { code: 'SCAN_NOT_FOUND' });
    if (job.terminalAt !== null && this.now() - job.terminalAt > this.retentionMs) {
      this.jobs.delete(scanId);
      this.terminalIds = this.terminalIds.filter((id) => id !== scanId);
      throw new HttpError(404, '扫描任务不存在', { code: 'SCAN_NOT_FOUND' });
    }
    return job;
  }

  private registerTerminal(job: Job): void {
    if (!this.terminalIds.includes(job.id)) this.terminalIds.push(job.id);
  }

  private cleanupActive(job: Job): void {
    if (this.active === job) this.active = null;
  }

  /** 终态保留：最近 maxTerminal 个且在 retentionMs 内；超出的从 jobs/terminalIds 移除。 */
  private prune(now: number): void {
    const kept: string[] = [];
    for (const id of this.terminalIds) {
      const job = this.jobs.get(id);
      if (!job || job.terminalAt === null) continue;
      if (now - job.terminalAt > this.retentionMs) { this.jobs.delete(id); continue; }
      kept.push(id);
    }
    while (kept.length > this.maxTerminal) {
      const id = kept.shift() as string;
      this.jobs.delete(id);
    }
    this.terminalIds = kept;
  }

  private waitFor(job: Job, waitMs: number): Promise<void> {
    if (waitMs <= 0 || job.terminalAt !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      timer.unref?.();
      job.done.then(finish, finish);
    });
  }

  private applyProgress(job: Job, result: RawScanResult): void {
    if (result.repos) job.state.repos = result.repos.map((r) => ({ ...r }));
    if (typeof result.visitedDirs === 'number') job.state.visitedDirs = result.visitedDirs;
    if (typeof result.skipped === 'number') job.state.skipped = result.skipped;
  }

  private finishCancelled(job: Job, now: number, result?: RawScanResult): void {
    if (result) this.applyProgress(job, result);
    job.state.status = 'cancelled';
    job.state.complete = false;
    job.state.truncated = true;
    job.state.stoppedBy = 'cancelled';
    job.state.scannedAt = null;
    job.state.added = 0;
    job.state.elapsedMs = Math.max(0, now - job.startedAt);
    if (job.terminalAt === null) { job.terminalAt = now; this.registerTerminal(job); }
  }

  private async run(job: Job): Promise<void> {
    let result: RawScanResult | null = null;
    let fatal: unknown = null;
    try {
      result = await this.scanner.scan({
        roots: job.roots,
        depth: job.depth,
        mode: job.mode,
        ...(job.scope === 'all' ? { limits: SCAN_LIMITS_ALL, maxDepthLimit: MAX_SCAN_DEPTH_ALL } : {}),
        ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
        // 生产路径默认增量（目录指纹缓存）；GIT_ATLAS_SCAN_INCREMENTAL=0 关闭（scanner 在 env=0 时强制回退全量）。
        incremental: process.env.GIT_ATLAS_SCAN_INCREMENTAL !== '0',
        signal: job.abort.signal,
        onUpdate: (p) => {
          if (job.state.status !== 'running') return;
          if (Array.isArray(p.repos)) job.state.repos = p.repos.map((r) => ({ ...r }));
          if (typeof p.visitedDirs === 'number') job.state.visitedDirs = p.visitedDirs;
          if (typeof p.skipped === 'number') job.state.skipped = p.skipped;
        },
      });
    } catch (err) {
      fatal = err;
    }
    const now = this.now();
    // 已由 cancel() 终结：只清理引用；不覆盖状态、不合并、不写 lastScan。
    if (job.cancelled || job.state.status !== 'running') {
      if (job.state.status === 'running') this.finishCancelled(job, now, result ?? undefined);
      this.cleanupActive(job);
      this.prune(now);
      return;
    }
    if (job.abort.signal.aborted || (result && result.stoppedBy === 'cancelled')) {
      this.finishCancelled(job, now, result ?? undefined);
      this.cleanupActive(job);
      this.prune(now);
      return;
    }
    try {
      if (fatal || !result || result.stoppedBy === 'error') {
        // 致命错误/扫描器抛出：done + stoppedBy:'error'；不合并、不写 lastScan。
        if (result) this.applyProgress(job, result);
        job.state.status = 'done';
        job.state.complete = false;
        job.state.truncated = true;
        job.state.stoppedBy = 'error';
        job.state.scannedAt = null;
        job.state.added = 0;
        job.state.errors = this.capErrors([
          ...job.state.errors,
          { path: job.roots[0] ?? '', message: fatal ? shortError(fatal) : '扫描失败' },
        ]);
        job.state.elapsedMs = Math.max(0, now - job.startedAt);
        job.terminalAt = now;
        this.registerTerminal(job);
        this.cleanupActive(job);
        this.prune(now);
        return;
      }

      this.applyProgress(job, result);
      job.state.status = 'done';
      job.state.complete = result.complete === true;
      job.state.truncated = result.truncated === true;
      if (result.stoppedBy) job.state.stoppedBy = result.stoppedBy; else delete job.state.stoppedBy;
      job.state.errors = this.capErrors(result.errors ?? []);
      const added = this.catalog.mergeScan(result, job.roots, { replaceAll: job.scope === 'all' });
      const scannedAt = new Date(now).toISOString();
      job.state.scannedAt = scannedAt;
      job.state.added = added;
      job.state.elapsedMs = Math.max(0, now - job.startedAt);
      this.catalog.markScan({
        scannedAt,
        complete: job.state.complete,
        truncated: job.state.truncated,
        errors: job.state.errors,
        scope: job.scope,
      });
      job.terminalAt = now;
      this.registerTerminal(job);
      this.cleanupActive(job);
      this.prune(now);
    } catch (err) {
      // 合并/写盘阶段的意外错误：转成 error 终态，不让 worker 未处理拒绝。
      job.state.status = 'done';
      job.state.complete = false;
      job.state.truncated = true;
      job.state.stoppedBy = 'error';
      job.state.scannedAt = null;
      job.state.added = 0;
      job.state.elapsedMs = Math.max(0, now - job.startedAt);
      job.state.errors = this.capErrors([
        ...job.state.errors,
        { path: job.roots[0] ?? '', message: shortError(err) },
      ]);
      if (job.terminalAt === null) { job.terminalAt = now; this.registerTerminal(job); }
      this.cleanupActive(job);
      this.prune(now);
    }
  }

  private capErrors(errors: ScanError[]): ScanError[] {
    const out: ScanError[] = [];
    for (const e of errors) {
      if (!e || typeof e.path !== 'string' || typeof e.message !== 'string') continue;
      out.push({ path: e.path, message: e.message.slice(0, 300) });
      if (out.length >= MAX_SCAN_ERRORS) break;
    }
    return out;
  }
}
