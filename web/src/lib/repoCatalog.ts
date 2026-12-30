import { useSyncExternalStore } from 'react';
import type {
  CatalogEntry,
  RepoCatalogView,
  RepoInfo,
  ScanError,
  ScanInput,
  ScanState,
  WorktreeStatus,
} from '@shared/types';
import { api, ApiError } from '../api';

export type CatalogFilter = 'all' | 'pinned' | 'recent' | 'discovered';

export interface RepoCatalogGateway {
  catalog(refresh?: boolean): Promise<RepoCatalogView>;
  pin(path: string): Promise<{ entry: CatalogEntry }>;
  unpin(path: string): Promise<{ entry: CatalogEntry | null }>;
  removeRecent(path: string): Promise<void>;
  openRepo(path: string): Promise<{ repo: RepoInfo; status: WorktreeStatus }>;
  startScan(input: ScanInput): Promise<ScanState>;
  scanStatus(scanId: string): Promise<ScanState>;
  cancelScan(scanId: string): Promise<ScanState>;
}

export interface RepoCatalogSnapshot {
  readonly entries: readonly CatalogEntry[];
  readonly scanRoots: readonly string[];
  readonly scannedAt: string | null;
  readonly scanScope: 'roots' | 'all' | null;
  readonly truncated: boolean;
  readonly errors: readonly ScanError[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: unknown;
  readonly scan: ScanState | null;
  readonly scanError: unknown;
  readonly openingPath: string | null;
  readonly pendingPaths: readonly string[];
}

export interface ScanOptions {
  roots?: string[];
  mode?: ScanInput['mode'];
  scope?: ScanInput['scope'];
  /** 用户显式发起扫描时，遇到 SCAN_BUSY 先取消旧扫描再重试一次。 */
  preempt?: boolean;
}

/** 名称/路径大小写不敏感、多词 AND 的纯前端查询。 */
export class RepoQuery {
  readonly tokens: string[];
  readonly filter: CatalogFilter;

  constructor(text = '', filter: CatalogFilter = 'all') {
    this.tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    this.filter = filter;
  }

  matches(entry: CatalogEntry): boolean {
    if (this.tokens.length === 0) return true;
    const haystack = (entry.name + '\n' + entry.path).toLowerCase();
    return this.tokens.every((token) => haystack.includes(token));
  }

  accepts(entry: CatalogEntry): boolean {
    switch (this.filter) {
      case 'pinned': return entry.pinned;
      case 'recent': return entry.lastOpened != null || entry.sources.includes('recent');
      case 'discovered': return entry.sources.includes('discovered');
      default: return true;
    }
  }

  apply(entries: readonly CatalogEntry[]): CatalogEntry[] {
    return RepoQuery.sort(entries.filter((entry) => this.matches(entry) && this.accepts(entry)));
  }

  static counts(entries: readonly CatalogEntry[]): Record<CatalogFilter, number> {
    let pinned = 0;
    let recent = 0;
    let discovered = 0;
    for (const entry of entries) {
      if (entry.pinned) pinned++;
      if (entry.lastOpened != null || entry.sources.includes('recent')) recent++;
      if (entry.sources.includes('discovered')) discovered++;
    }
    return { all: entries.length, pinned, recent, discovered };
  }

  /** pinned（pinnedAt 倒序）→ recent（lastOpened 倒序）→ discovered（名称）；同路径只留一条。 */
  static sort(entries: readonly CatalogEntry[]): CatalogEntry[] {
    const byPath = new Map<string, CatalogEntry>();
    for (const entry of entries) {
      const key = entry.path.toLowerCase();
      if (!byPath.has(key)) byPath.set(key, entry);
    }
    const rank = (entry: CatalogEntry) => {
      if (entry.pinned) return 0;
      if (entry.lastOpened != null || entry.sources.includes('recent')) return 1;
      return 2;
    };
    return [...byPath.values()].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 0) {
        const pa = a.pinnedAt ?? 0;
        const pb = b.pinnedAt ?? 0;
        if (pa !== pb) return pb - pa;
      } else if (ra === 1) {
        const la = a.lastOpened ?? 0;
        const lb = b.lastOpened ?? 0;
        if (la !== lb) return lb - la;
      }
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || a.path.localeCompare(b.path);
    });
  }
}

const SCAN_POLL_MS = 600;

function catalogErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '');
}

/**
 * 仓库目录的唯一前端状态源：持有服务端快照、扫描轮询、置顶乐观更新与打开动作。
 * 视图只通过 useRepoCatalog / useSyncExternalStore 订阅，不直接改状态。
 */
export class RepoCatalogStore {
  private snapshot: RepoCatalogSnapshot = {
    entries: [],
    scanRoots: [],
    scannedAt: null,
    scanScope: null,
    truncated: false,
    errors: [],
    loading: false,
    loaded: false,
    error: null,
    scan: null,
    scanError: null,
    openingPath: null,
    pendingPaths: [],
  };
  private readonly listeners = new Set<() => void>();
  private lastLoadedAt = 0;
  private loadPromise: Promise<void> | null = null;
  private queuedForce = false;
  private loadSeq = 0;
  private scanPollTimer: ReturnType<typeof setTimeout> | null = null;
  private scanPromise: Promise<ScanState | null> | null = null;
  private startInFlight = false;
  private openPromise: Promise<{ repo: RepoInfo; status: WorktreeStatus }> | null = null;
  private cancelRequested = false;
  private disposed = false;

  constructor(
    private readonly gateway: RepoCatalogGateway,
    private readonly staleMs = 30_000,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): RepoCatalogSnapshot => this.snapshot;

  private setSnapshot(patch: Partial<RepoCatalogSnapshot>): void {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private setPending(path: string, pending: boolean): void {
    const exists = this.snapshot.pendingPaths.includes(path);
    if (pending === exists) return;
    this.setSnapshot({
      pendingPaths: pending
        ? [...this.snapshot.pendingPaths, path]
        : this.snapshot.pendingPaths.filter((p) => p !== path),
    });
  }

  /** 拉取目录；同一时刻只允许一个请求，force 在飞行中排队一次。失败保留旧列表。 */
  ensureFresh(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!force && this.snapshot.loaded && Date.now() - this.lastLoadedAt < this.staleMs && !this.snapshot.error) {
      return Promise.resolve();
    }
    if (this.loadPromise) {
      if (force) this.queuedForce = true;
      return this.loadPromise;
    }
    this.loadPromise = this.runLoad(force).finally(() => { this.loadPromise = null; });
    return this.loadPromise;
  }

  refresh(): Promise<void> {
    return this.ensureFresh(true);
  }

  private async runLoad(force: boolean): Promise<void> {
    let useForce = force;
    do {
      this.queuedForce = false;
      const seq = ++this.loadSeq;
      this.setSnapshot({ loading: true, error: null });
      try {
        const view = await this.gateway.catalog(useForce);
        if (this.disposed || seq !== this.loadSeq) continue;
        this.lastLoadedAt = Date.now();
        this.setSnapshot({
          entries: [...view.entries],
          scanRoots: [...view.scanRoots],
          scannedAt: view.scannedAt,
          scanScope: view.scanScope ?? 'roots',
          truncated: view.truncated,
          errors: [...view.errors],
          loading: false,
          loaded: true,
          error: null,
        });
      } catch (error) {
        if (!this.disposed && seq === this.loadSeq) {
          this.setSnapshot({ loading: false, error, loaded: this.snapshot.loaded });
        }
      }
      useForce = this.queuedForce;
    } while (this.queuedForce && !this.disposed);
  }

  /** 启动或接入扫描；显式扫描在 SCAN_BUSY 时抢占一次。 */
  scan(options: ScanOptions = {}): Promise<ScanState | null> {
    if (this.disposed) return Promise.resolve(null);
    const active = this.snapshot.scan;
    if (active?.status === 'running' && !options.preempt) {
      if (this.scanPollTimer == null && !this.scanPromise) this.schedulePoll();
      return Promise.resolve(active);
    }
    if (this.scanPromise) return this.scanPromise;
    const promise = this.beginScan(options)
      .catch((error: unknown) => {
        if (!this.disposed) this.setSnapshot({ scanError: error });
        return null;
      })
      .finally(() => { this.scanPromise = null; });
    this.scanPromise = promise;
    return promise;
  }

  private async beginScan(options: ScanOptions): Promise<ScanState | null> {
    const input: ScanInput = {};
    if (options.roots && options.roots.length > 0) input.roots = options.roots;
    if (options.mode) input.mode = options.mode;
    if (options.scope) input.scope = options.scope;
    if (options.preempt) this.clearPoll();
    this.setSnapshot({ scanError: null });
    let state: ScanState;
    this.startInFlight = true;
    try {
      try {
        state = await this.gateway.startScan(input);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'SCAN_BUSY' && error.scanId) {
          if (options.preempt) {
            try {
              await this.gateway.cancelScan(error.scanId);
            } catch (cancelError) {
              if (!(cancelError instanceof ApiError && cancelError.code === 'SCAN_NOT_FOUND')) throw cancelError;
            }
            state = await this.gateway.startScan(input);
          } else {
            state = await this.gateway.scanStatus(error.scanId);
          }
        } else {
          throw error;
        }
      }
    } catch (error) {
      this.cancelRequested = false;
      if (this.snapshot.scan?.status === 'running') this.schedulePoll();
      throw error;
    } finally {
      this.startInFlight = false;
    }
    if (this.cancelRequested) {
      this.cancelRequested = false;
      if (state.status === 'running') {
        try {
          state = await this.gateway.cancelScan(state.scanId);
        } catch (error) {
          if (!(error instanceof ApiError && error.code === 'SCAN_NOT_FOUND')) {
            this.setSnapshot({ scanError: error, scan: { ...state, status: 'cancelled', stoppedBy: 'error' } });
            return state;
          }
        }
      }
    }
    this.setSnapshot({ scan: state, scanError: null });
    if (state.status === 'running') this.schedulePoll();
    else await this.afterTerminalScan();
    return state;
  }

  async cancelScan(): Promise<void> {
    this.clearPoll();
    const active = this.snapshot.scan;
    if (this.startInFlight) this.cancelRequested = true;
    if (!active || active.status !== 'running') {
      return;
    }
    try {
      const state = await this.gateway.cancelScan(active.scanId);
      this.setSnapshot({ scan: state });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'SCAN_NOT_FOUND') {
        this.setSnapshot({ scan: { ...active, status: 'cancelled', stoppedBy: 'cancelled' } });
      } else {
        this.setSnapshot({ scanError: error, scan: { ...active, status: 'cancelled', stoppedBy: 'error' } });
      }
    }
  }

  private clearPoll(): void {
    if (this.scanPollTimer != null) {
      clearTimeout(this.scanPollTimer);
      this.scanPollTimer = null;
    }
  }

  private schedulePoll(): void {
    this.clearPoll();
    this.scanPollTimer = setTimeout(() => {
      this.scanPollTimer = null;
      void this.pollScan();
    }, SCAN_POLL_MS);
  }

  private async pollScan(): Promise<void> {
    const active = this.snapshot.scan;
    if (this.disposed || !active || active.status !== 'running') return;
    try {
      const state = await this.gateway.scanStatus(active.scanId);
      const latest = this.snapshot.scan;
      if (this.disposed || !latest || latest.scanId !== active.scanId || latest.status !== 'running') return;
      this.setSnapshot({ scan: state, scanError: null });
      if (state.status === 'running') this.schedulePoll();
      else await this.afterTerminalScan();
    } catch (error) {
      const latest = this.snapshot.scan;
      if (this.disposed || !latest || latest.scanId !== active.scanId || latest.status !== 'running') return;
      if (error instanceof ApiError && error.code === 'SCAN_NOT_FOUND') {
        this.setSnapshot({ scan: { ...active, status: 'cancelled', stoppedBy: 'cancelled' } });
        await this.ensureFresh(true);
      } else {
        this.setSnapshot({ scan: { ...active, status: 'cancelled', stoppedBy: 'error' }, scanError: error });
      }
    }
  }

  private async afterTerminalScan(): Promise<void> {
    if (this.disposed) return;
    await this.ensureFresh(true);
  }

  clearScanError(): void {
    this.setSnapshot({ scanError: null });
  }

  /** 乐观置顶/取消置顶；失败只回滚该条的固定字段。 */
  async togglePin(path: string): Promise<void> {
    if (this.disposed || this.snapshot.pendingPaths.includes(path)) return;
    const current = this.snapshot.entries.find((entry) => entry.path === path);
    if (!current) return;
    const wantPin = !current.pinned;
    if (wantPin && !current.openable) throw new Error('这个项目无法置顶');
    const optimistic: CatalogEntry = {
      ...current,
      pinned: wantPin,
      pinnedAt: wantPin ? Date.now() : undefined,
      sources: wantPin
        ? Array.from(new Set([...current.sources, 'pinned' as const]))
        : current.sources.filter((source) => source !== 'pinned'),
    };
    this.setPending(path, true);
    this.setSnapshot({ entries: RepoQuery.sort(this.snapshot.entries.map((entry) => (entry.path === path ? optimistic : entry))) });
    try {
      const result = wantPin ? await this.gateway.pin(path) : await this.gateway.unpin(path);
      if (this.disposed) return;
      if (result.entry) {
        const serverEntry = result.entry;
        this.setSnapshot({ entries: RepoQuery.sort(this.snapshot.entries.map((entry) => (entry.path === path ? serverEntry : entry))) });
      } else {
        this.setSnapshot({ entries: RepoQuery.sort(this.snapshot.entries.filter((entry) => entry.path !== path)) });
      }
    } catch (error) {
      if (!this.disposed) {
        this.setSnapshot({
          entries: RepoQuery.sort(this.snapshot.entries.map((entry) => (
            entry.path === path
              ? { ...entry, pinned: current.pinned, pinnedAt: current.pinnedAt, sources: current.sources }
              : entry
          ))),
        });
      }
      throw error;
    } finally {
      this.setPending(path, false);
    }
  }

  /** 移除最近/置顶记录；discovered 来源由服务端保留，刷新后按真实来源显示。 */
  async removeRecent(path: string): Promise<void> {
    if (this.disposed || this.snapshot.pendingPaths.includes(path)) return;
    this.setPending(path, true);
    try {
      await this.gateway.removeRecent(path);
      await this.ensureFresh(true);
    } finally {
      this.setPending(path, false);
    }
  }

  /** 打开仓库；期间锁住其他打开动作，成功后更新本地 lastOpened 并后台校准。 */
  async open(path: string): Promise<{ repo: RepoInfo; status: WorktreeStatus }> {
    if (this.openPromise) return this.openPromise;
    this.setSnapshot({ openingPath: path });
    const promise = (async () => {
      try {
        const result = await this.gateway.openRepo(path);
        this.markOpened(path);
        void this.ensureFresh(true);
        return result;
      } catch (error) {
        const code = error instanceof ApiError ? error.code : undefined;
        if (code === 'REPO_NOT_OPEN' || code === 'DIR_MISSING' || code === 'REPO_MISSING' || (error instanceof ApiError && error.status === 404)) {
          this.markMissing(path);
        }
        throw error;
      } finally {
        this.setSnapshot({ openingPath: null });
        this.openPromise = null;
      }
    })();
    this.openPromise = promise;
    return promise;
  }

  markOpened(path: string): void {
    const now = Date.now();
    const entries = this.snapshot.entries.map((entry) => (
      entry.path === path
        ? { ...entry, lastOpened: now, sources: Array.from(new Set([...entry.sources, 'recent' as const])) }
        : entry
    ));
    if (entries.some((entry) => entry.path === path)) {
      this.setSnapshot({ entries: RepoQuery.sort(entries) });
    }
  }

  markMissing(path: string): void {
    const entries = this.snapshot.entries.map((entry) => (
      entry.path === path
        ? { ...entry, exists: false, isRepo: false, kind: 'missing' as const, bare: false, openable: false }
        : entry
    ));
    this.setSnapshot({ entries: RepoQuery.sort(entries) });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRequested = false;
    this.clearPoll();
    this.listeners.clear();
  }
}

const apiCatalogGateway: RepoCatalogGateway = {
  catalog: (refresh = false) => api.repoCatalog(refresh),
  pin: async (path) => {
    const result = await api.pinRepo(path);
    return { entry: result.entry };
  },
  unpin: async (path) => {
    const result = await api.unpinRepo(path);
    return { entry: result.entry };
  },
  removeRecent: async (path) => { await api.removeRecent(path); },
  openRepo: (path) => api.openRepo(path),
  startScan: (input) => api.scanRepos(input),
  scanStatus: (scanId) => api.scanStatus(scanId),
  cancelScan: (scanId) => api.cancelScan(scanId),
};

export const repoCatalogStore = new RepoCatalogStore(apiCatalogGateway);

export function useRepoCatalog(store: RepoCatalogStore = repoCatalogStore): RepoCatalogSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function isCatalogErrorCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}

export function catalogErrorText(error: unknown): string {
  return catalogErrorMessage(error);
}

/**
 * 扫描进行中时把服务端已找到的仓库先并入展示列表，避免整盘扫描期间「已找到 N 个」
 * 与列表行数长期不一致。扫描完成后的目录快照会接管这些条目（来源/时间/固定等以服务端为准）。
 */
export function entriesWithLiveScan(snap: RepoCatalogSnapshot): CatalogEntry[] {
  const base = [...snap.entries];
  const scan = snap.scan;
  if (!scan || scan.status !== 'running' || !Array.isArray(scan.repos) || scan.repos.length === 0) return base;
  const seen = new Set(base.map((entry) => entry.path.toLowerCase()));
  const live: CatalogEntry[] = [];
  for (const repo of scan.repos) {
    const key = repo.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    live.push({
      path: repo.path,
      name: repo.name,
      exists: true,
      isRepo: true,
      kind: repo.kind,
      bare: repo.kind === 'bare',
      openable: true,
      pinned: false,
      lastOpened: null,
      mtimeMs: repo.mtimeMs,
      sources: ['discovered'],
    });
  }
  return live.length > 0 ? RepoQuery.sort([...base, ...live]) : base;
}
