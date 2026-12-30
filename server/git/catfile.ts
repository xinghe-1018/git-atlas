import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { runGit } from './exec.ts';

/**
 * Persistent `git cat-file --batch` process pool（Phase 3 spike）。
 *
 * - 默认关闭：只有 GIT_ATLAS_CATFILE=1（或显式调用 CatFilePool）才启用；readObject() 在 flag 关闭时
 *   直接走一次性 spawn/runGit 回退，行为与旧路径一致。
 * - 按仓库 1-2 个 worker；进程内全局 LRU（默认 4 个仓库池，GIT_ATLAS_CATFILE_MAX_POOLS 可调）。
 * - 每个请求有超时（默认 5s，GIT_ATLAS_CATFILE_TIMEOUT_MS）；worker 崩溃/超时/协议错误会重启并重试一次，
 *   仍失败则自动回退到一次性 spawn/runGit（stats.fallbacks 计数），调用方无感。
 * - 响应字节上限（默认 8MB，GIT_ATLAS_CATFILE_MAX_BYTES）：超限对象被丢弃读取并返回 null，
 *   worker 保持同步不崩溃；不会把大对象读进内存。
 * - dispose() 杀掉所有 worker 并拒绝挂起请求；进程退出前应调用 disposeAllCatFilePools()。
 */

export const CATFILE_DEFAULT_TIMEOUT_MS = 5000;
export const CATFILE_DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const CATFILE_MAX_WORKERS = 2;
const CATFILE_DEFAULT_MAX_POOLS = 4;
const MAX_HEADER_LINE = 16 * 1024;
const MAX_STDERR = 8 * 1024;

export interface CatFileObject {
  type: string;
  bytes: Buffer;
}

export interface CatFilePoolOptions {
  /** 每仓库 worker 数，1-2（默认 1）。 */
  workers?: number;
  /** 单个响应对象字节上限（默认 GIT_ATLAS_CATFILE_MAX_BYTES 或 8MB）。 */
  maxResponseBytes?: number;
  /** 单请求超时毫秒（默认 GIT_ATLAS_CATFILE_TIMEOUT_MS 或 5000）。 */
  timeoutMs?: number;
}

export interface CatFileStats {
  reads: number;
  hits: number;
  missing: number;
  oversized: number;
  errors: number;
  fallbacks: number;
  restarts: number;
  timeouts: number;
  activeWorkers: number;
}

/** 特性开关：默认关闭，只有显式 GIT_ATLAS_CATFILE=1 才启用进程池。 */
export function isCatFileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GIT_ATLAS_CATFILE === '1';
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function defaultMaxBytes(): number {
  return envInt('GIT_ATLAS_CATFILE_MAX_BYTES', CATFILE_DEFAULT_MAX_BYTES, 1024, 64 * 1024 * 1024);
}

function defaultTimeoutMs(): number {
  return envInt('GIT_ATLAS_CATFILE_TIMEOUT_MS', CATFILE_DEFAULT_TIMEOUT_MS, 100, 120_000);
}

/** 构造干净的子进程 env：与 exec.runGit 同口径，剔除令牌与外部配置注入。 */
function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C',
  };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PAT', 'GH_ENTERPRISE_TOKEN', 'GIT_ASKPASS', 'SSH_ASKPASS', 'EDITOR', 'VISUAL']) {
    delete env[key];
  }
  if (process.platform === 'win32') {
    for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) {
      const value = env[key];
      if (value && (value.startsWith('/') || !existsSync(value))) env[key] = tmpdir();
    }
  }
  return env;
}

function killTree(child: ReturnType<typeof spawn>, pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { /* ignore */ });
    } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

/** 合法 rev/object 规格：非空、≤1024、无空白/控制字符、不以 '-' 开头。非法规格视为 missing（返回 null）。 */
export function isValidCatFileSpec(revSpec: unknown): revSpec is string {
  return typeof revSpec === 'string'
    && revSpec.length > 0
    && revSpec.length <= 1024
    && !/^-/.test(revSpec)
    && !/[\s\0]/.test(revSpec);
}

const HEADER_RE = /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64}) (blob|tree|commit|tag) (\d+)$/;

type JobOutcome =
  | { status: 'ok'; object: CatFileObject }
  | { status: 'missing' }
  | { status: 'oversized' };

interface Job {
  spec: string;
  outcome: Promise<JobOutcome>;
  resolve: (v: JobOutcome) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
  settled: boolean;
  worker?: WorkerSlot;
  timedOut: boolean;
}

interface WorkerSlot {
  child: ReturnType<typeof spawn>;
  pid?: number;
  alive: boolean;
  buffer: Buffer;
  stderr: string;
  current: Job | null;
  headerDone: boolean;
  expected: number;
  got: number;
  chunks: Buffer[];
  discard: boolean;
  typeName?: string;
  terminating: Promise<void> | null;
  onDone: () => void;
}

interface PoolEntry {
  pool: CatFilePool;
  lastUsed: number;
}

function parseHeaderLine(line: string): { type: 'ok'; typeName: string; size: number } | { type: 'missing' } | { type: 'error'; message: string } {
  const m = HEADER_RE.exec(line);
  if (m) {
    const size = Number(m[3]);
    if (!Number.isSafeInteger(size) || size < 0) return { type: 'error', message: 'invalid object size' };
    return { type: 'ok', typeName: m[2]!, size };
  }
  if (/ (missing|ambiguous)$/.test(line) || line === 'missing' || line === 'ambiguous') return { type: 'missing' };
  return { type: 'error', message: line.slice(0, 200) || 'unexpected cat-file header' };
}

export class CatFilePool {
  readonly repo: string;
  private readonly workerCount: number;
  private readonly maxResponseBytes: number;
  private readonly timeoutMs: number;
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: Job[] = [];
  private readonly counters = {
    reads: 0, hits: 0, missing: 0, oversized: 0, errors: 0, fallbacks: 0, restarts: 0, timeouts: 0,
  };
  private disposed = false;

  constructor(repo: string, opts: CatFilePoolOptions = {}) {
    this.repo = repo;
    this.workerCount = Math.min(CATFILE_MAX_WORKERS, Math.max(1, Math.trunc(opts.workers ?? 1)));
    this.maxResponseBytes = Math.max(1024, Math.trunc(opts.maxResponseBytes ?? defaultMaxBytes()));
    this.timeoutMs = Math.max(50, Math.trunc(opts.timeoutMs ?? defaultTimeoutMs()));
  }

  stats(): CatFileStats {
    return { ...this.counters, activeWorkers: this.slots.filter((s) => s.alive).length };
  }

  /** 诊断/测试用：当前存活 worker 的 PID 列表。 */
  workerPids(): number[] {
    return this.slots.filter((s) => s.alive && s.pid).map((s) => s.pid as number);
  }

  /**
   * 读取 rev/object：返回 {type, bytes}；对象不存在/歧义/规格非法/超过字节上限/池已 dispose 时返回 null。
   * 池内部错误（超时/崩溃）会重启重试一次，仍失败则自动回退一次性 spawn/runGit。
   */
  async read(revSpec: string): Promise<CatFileObject | null> {
    if (this.disposed) return null;
    if (!isValidCatFileSpec(revSpec)) return null;
    this.counters.reads += 1;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.disposed) return null;
      try {
        const outcome = await this.enqueue(revSpec);
        if (outcome.status === 'ok') { this.counters.hits += 1; return outcome.object; }
        if (outcome.status === 'missing') { this.counters.missing += 1; return null; }
        this.counters.oversized += 1;
        return null;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.counters.errors += 1;
        if (this.disposed) return null;
        if (attempt === 0) { this.counters.restarts += 1; continue; }
      }
    }
    // 回退：一次性 spawn/runGit。任何池错误都不应向上冒泡（除非回退本身也失败）。
    this.counters.fallbacks += 1;
    try {
      return await fallbackRead(this.repo, revSpec, { maxResponseBytes: this.maxResponseBytes, timeoutMs: this.timeoutMs });
    } catch (err) {
      throw lastError ?? (err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** 杀掉全部 worker、拒绝挂起请求；幂等。返回后 workerPids() 为空。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const job of [...this.queue]) this.failJob(job, new Error('CatFilePool disposed'));
    this.queue.length = 0;
    const slots = [...this.slots];
    this.slots.length = 0;
    await Promise.allSettled(slots.map((slot) => this.terminateSlot(slot, new Error('CatFilePool disposed'))));
  }

  // ---------- internals ----------

  private enqueue(revSpec: string): Promise<JobOutcome> {
    return new Promise<JobOutcome>((resolve, reject) => {
      const job: Job = { spec: revSpec, resolve, reject, settled: false, timedOut: false, outcome: undefined as unknown as Promise<JobOutcome> };
      job.timer = setTimeout(() => {
        if (job.settled) return;
        job.timedOut = true;
        this.counters.timeouts += 1;
        const idx = this.queue.indexOf(job);
        if (idx >= 0) this.queue.splice(idx, 1);
        if (job.worker) {
          const slot = job.worker;
          job.worker = undefined;
          slot.current = null;
          void this.terminateSlot(slot, new Error('cat-file request timeout'));
        }
        this.failJob(job, new Error('cat-file request timeout'));
        this.pump();
      }, this.timeoutMs);
      job.timer.unref?.();
      this.queue.push(job);
      this.pump();
    });
  }

  private failJob(job: Job, err: Error): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) clearTimeout(job.timer);
    job.reject(err);
  }

  private settleJob(job: Job, outcome: JobOutcome): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) clearTimeout(job.timer);
    job.worker = undefined;
    job.resolve(outcome);
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.queue.length > 0) {
      const alive = this.slots.filter((s) => s.alive);
      let slot = alive.find((s) => s.current === null);
      if (!slot) {
        if (alive.length >= this.workerCount) return;
        slot = this.spawnSlot();
      }
      const job = this.queue.shift() as Job;
      if (job.settled) continue;
      job.worker = slot;
      slot.current = job;
      this.resetParser(slot);
      this.writeSpec(slot, job);
    }
  }

  private writeSpec(slot: WorkerSlot, job: Job): void {
    try {
      slot.child.stdin?.write(job.spec + '\n');
    } catch (err) {
      void this.terminateSlot(slot, err instanceof Error ? err : new Error(String(err)));
    }
  }

  private resetParser(slot: WorkerSlot): void {
    slot.buffer = Buffer.alloc(0);
    slot.headerDone = false;
    slot.expected = 0;
    slot.got = 0;
    slot.chunks = [];
    slot.discard = false;
  }

  private spawnSlot(): WorkerSlot {
    const child = spawn('git', ['-c', 'core.quotepath=false', '-c', 'color.ui=false', 'cat-file', '--batch'], {
      cwd: this.repo,
      env: buildGitEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const slot: WorkerSlot = {
      child, pid: child.pid, alive: true, buffer: Buffer.alloc(0), stderr: '', current: null,
      headerDone: false, expected: 0, got: 0, chunks: [], discard: false, terminating: null, onDone: () => {},
    };
    this.slots.push(slot);
    child.stdout?.on('data', (d: Buffer | string) => this.onData(slot, Buffer.isBuffer(d) ? d : Buffer.from(d)));
    child.stderr?.on('data', (d: Buffer | string) => {
      const text = Buffer.isBuffer(d) ? d.toString('utf8') : d;
      slot.stderr = (slot.stderr + text).slice(-MAX_STDERR);
    });
    child.stdin?.on('error', () => { /* EPIPE 由 exit 处理 */ });
    const onDead = (reason: Error) => {
      if (!slot.alive) return;
      slot.alive = false;
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) this.slots.splice(idx, 1);
      const job = slot.current;
      const hadJob = job !== null;
      if (!hadJob && slot.terminating === null && !this.disposed) this.counters.restarts += 1;
      slot.current = null;
      if (job) {
        job.worker = undefined;
        this.failJob(job, reason);
      }
      this.pump();
    };
    child.on('error', (err) => onDead(err instanceof Error ? err : new Error(String(err))));
    child.on('close', (code) => {
      const detail = slot.stderr.trim() ? ': ' + slot.stderr.trim().split(/\r?\n/)[0] : '';
      onDead(new Error('cat-file worker exited (' + String(code) + ')' + detail));
    });
    return slot;
  }

  private onData(slot: WorkerSlot, chunk: Buffer): void {
    if (!slot.alive || !slot.current) return;
    slot.buffer = slot.buffer.length === 0 ? chunk : Buffer.concat([slot.buffer, chunk]);
    this.parse(slot);
  }

  private parse(slot: WorkerSlot): void {
    const job = slot.current;
    if (!job) { slot.buffer = Buffer.alloc(0); return; }
    for (;;) {
      if (!slot.headerDone) {
        const nl = slot.buffer.indexOf(0x0a);
        if (nl < 0) {
          if (slot.buffer.length > MAX_HEADER_LINE) {
            this.protocolError(slot, new Error('cat-file header too long'));
          }
          return;
        }
        const line = slot.buffer.subarray(0, nl).toString('utf8');
        slot.buffer = slot.buffer.subarray(nl + 1);
        const parsed = parseHeaderLine(line);
        if (parsed.type === 'missing') {
          this.finishJob(slot, job, { status: 'missing' });
          if (!slot.current) return;
          continue;
        }
        if (parsed.type === 'error') {
          this.protocolError(slot, new Error('cat-file protocol error: ' + parsed.message));
          return;
        }
        slot.headerDone = true;
        slot.expected = parsed.size + 1; // 内容 + 结尾 LF
        slot.got = 0;
        slot.chunks = [];
        slot.discard = parsed.size > this.maxResponseBytes;
        slot.typeName = parsed.typeName;
      }
      const remaining = slot.expected - slot.got;
      if (slot.buffer.length === 0) return;
      const take = Math.min(remaining, slot.buffer.length);
      const piece = slot.buffer.subarray(0, take);
      if (!slot.discard) slot.chunks.push(Buffer.from(piece));
      slot.got += take;
      slot.buffer = slot.buffer.subarray(take);
      if (slot.got < slot.expected) continue;
      if (slot.discard) {
        this.finishJob(slot, job, { status: 'oversized' });
      } else {
        const all = slot.chunks.length === 1 ? slot.chunks[0] as Buffer : Buffer.concat(slot.chunks);
        if (all.length < 1 || all[all.length - 1] !== 0x0a) {
          this.protocolError(slot, new Error('cat-file object terminator missing'));
          return;
        }
        this.finishJob(slot, job, { status: 'ok', object: { type: slot.typeName ?? 'blob', bytes: all.subarray(0, all.length - 1) } });
      }
      if (!slot.current) return;
      // 正常协议下一请求尚未发送，buffer 应为空；若残余则继续解析下一响应。
    }
  }

  private protocolError(slot: WorkerSlot, err: Error): void {
    const job = slot.current;
    slot.current = null;
    if (job) {
      job.worker = undefined;
      void this.terminateSlot(slot, err);
      this.failJob(job, err);
    } else {
      void this.terminateSlot(slot, err);
    }
    this.pump();
  }

  private finishJob(slot: WorkerSlot, job: Job, outcome: JobOutcome): void {
    slot.current = null;
    this.settleJob(job, outcome);
    // 一个 worker 一次只挂一个请求；清掉解析状态，等 pump 发送下一个。
    this.resetParser(slot);
  }

  private terminateSlot(slot: WorkerSlot, reason: Error): Promise<void> {
    if (slot.terminating) return slot.terminating;
    slot.alive = false;
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);
    const job = slot.current;
    slot.current = null;
    if (job) {
      job.worker = undefined;
      this.failJob(job, reason);
    }
    const done = new Promise<void>((resolve) => {
      if (slot.child.exitCode !== null || slot.child.signalCode !== null) { resolve(); return; }
      let finished = false;
      const finish = (): void => { if (finished) return; finished = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, 800);
      timer.unref?.();
      slot.child.once('close', finish);
      slot.child.once('error', finish);
      killTree(slot.child, slot.pid);
    });
    slot.terminating = done;
    return done;
  }
}

interface FallbackOptions {
  maxResponseBytes?: number;
  timeoutMs?: number;
}

/**
 * 一次性 spawn 回退（runGit 单次 `cat-file --batch`，stdin 写一行）：不依赖常驻进程。
 * 返回 {type, bytes} | null（missing/ambiguous/超上限/非法规格）；git 启动失败等真错误抛出。
 */
export async function fallbackRead(repo: string, revSpec: string, opts: FallbackOptions = {}): Promise<CatFileObject | null> {
  if (!isValidCatFileSpec(revSpec)) return null;
  const maxBytes = Math.max(1024, Math.trunc(opts.maxResponseBytes ?? defaultMaxBytes()));
  const timeoutMs = Math.max(50, Math.trunc(opts.timeoutMs ?? defaultTimeoutMs()));
  const r = await runGit(repo, ['cat-file', '--batch'], {
    input: revSpec + '\n',
    timeoutMs,
    rawStdout: true,
    silent: true,
  });
  const buf = r.stdoutBuffer ?? Buffer.from(r.stdout, 'utf8');
  const nl = buf.indexOf(0x0a);
  if (nl < 0) {
    if (r.code !== 0 || r.stderr.trim()) {
      throw new Error((r.stderr || r.stdout || 'git cat-file failed').trim().split(/\r?\n/)[0] || 'git cat-file failed');
    }
    return null;
  }
  const parsed = parseHeaderLine(buf.subarray(0, nl).toString('utf8'));
  if (parsed.type === 'missing') return null;
  if (parsed.type === 'error') {
    if (r.code !== 0 || /fatal:|error:/.test(parsed.message)) throw new Error(parsed.message);
    return null;
  }
  if (parsed.size > maxBytes) return null;
  const start = nl + 1;
  const end = start + parsed.size;
  if (buf.length < end + 1) {
    throw new Error('git cat-file fallback output truncated');
  }
  if (buf[end] !== 0x0a) throw new Error('git cat-file fallback terminator missing');
  return { type: parsed.typeName, bytes: Buffer.from(buf.subarray(start, end)) };
}

const pools = new Map<string, PoolEntry>();

function poolKey(repo: string): string {
  const resolved = repo.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function maxPools(): number {
  return envInt('GIT_ATLAS_CATFILE_MAX_POOLS', CATFILE_DEFAULT_MAX_POOLS, 1, 32);
}

/**
 * 取（或创建）某仓库的全局池（LRU 淘汰最久未用池并异步 dispose）。
 * 注意：此函数本身不检查 GIT_ATLAS_CATFILE；调用方（readObject）负责开关。
 */
export function getCatFilePool(repo: string, opts: CatFilePoolOptions = {}): CatFilePool {
  const key = poolKey(repo);
  const existing = pools.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing.pool;
  }
  const pool = new CatFilePool(repo, opts);
  pools.set(key, { pool, lastUsed: Date.now() });
  const limit = maxPools();
  while (pools.size > limit) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, entry] of pools) {
      if (entry.lastUsed < oldestAt) { oldestAt = entry.lastUsed; oldestKey = k; }
    }
    if (!oldestKey || oldestKey === key) break;
    const evicted = pools.get(oldestKey);
    pools.delete(oldestKey);
    if (evicted) void evicted.pool.dispose();
  }
  return pool;
}

/** 关闭并清空全部全局池（测试/优雅退出用）。 */
export async function disposeAllCatFilePools(): Promise<void> {
  const list = [...pools.values()].map((e) => e.pool);
  pools.clear();
  await Promise.allSettled(list.map((p) => p.dispose()));
}

export function catFilePoolCount(): number {
  return pools.size;
}

/**
 * 便捷入口（不修改 history.ts，由调用方按需接入）：
 * - GIT_ATLAS_CATFILE=1：走全局进程池（自动重启/回退）；
 * - 否则：一次性 spawn 回退（等价旧路径），绝不常驻子进程。
 * 特性开关每次调用时读取 env（测试/运行时切换立即生效）。
 */
export async function readObject(repo: string, revSpec: string, opts: CatFilePoolOptions = {}): Promise<CatFileObject | null> {
  if (isCatFileEnabled()) {
    try {
      const pool = getCatFilePool(repo, opts);
      return await pool.read(revSpec);
    } catch {
      // 池层任何意外错误都不外抛：回退一次性 spawn。
      return fallbackRead(repo, revSpec, { maxResponseBytes: opts.maxResponseBytes, timeoutMs: opts.timeoutMs });
    }
  }
  return fallbackRead(repo, revSpec, { maxResponseBytes: opts.maxResponseBytes, timeoutMs: opts.timeoutMs });
}
