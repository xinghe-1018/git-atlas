import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { badRequest, badRequestWithCode } from '../errors.ts';
import { isDir, normKey, normPath, resolveRepoPaths, samePath } from './repo-paths.ts';
import { MAX_DISCOVERED, RepoRegistry } from './repo-registry.ts';
import type { StoredDiscovered, StoredLastScan } from './repo-registry.ts';
import { MAX_SCAN_ROOTS, validateScanRoot } from './scanner.ts';
import type { RawScanResult } from './scanner.ts';
import type {
  CatalogEntry, CatalogSource, PinnedRepo, RecentRepo, RepoCatalogView, ReposResponse,
  ScannedRepo, ScanError, ScanStopReason,
} from '../../shared/types.ts';

export type { RawScanResult };

/** 裸仓库目录：HEAD 文件 + objects/ + refs/（不要求 config 中 bare=true）。 */
export function isBareRepoDir(dir: string): boolean {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    if (!fs.statSync(path.join(dir, 'HEAD')).isFile()) return false;
    if (!fs.statSync(path.join(dir, 'objects')).isDirectory()) return false;
    if (!fs.statSync(path.join(dir, 'refs')).isDirectory()) return false;
    return true;
  } catch { return false; }
}

/** 纯 fs 分类：不存在→missing；工作树根（有 .git）→worktree；裸库→bare；其它→other。 */
export function classifyRepoDir(dir: string): 'worktree' | 'bare' | 'other' | 'missing' {
  let st: fs.Stats;
  try { st = fs.statSync(dir); } catch { return 'missing'; }
  if (!st.isDirectory()) return 'other';
  if (resolveRepoPaths(dir)) return 'worktree';
  if (isBareRepoDir(dir)) return 'bare';
  return 'other';
}

function parsePath(input: unknown, field = 'path'): string {
  let v: unknown = input;
  if (input && typeof input === 'object' && !Array.isArray(input)) v = (input as Record<string, unknown>)[field];
  if (typeof v !== 'string' || v.trim() === '') throw badRequest(`缺少参数 ${field}`);
  return normPath(v.trim());
}

interface Acc {
  path: string;
  name: string;
  hasRecent: boolean;
  hasPin: boolean;
  hasDiscovered: boolean;
  lastOpened: number | null;
  pinnedAt: number | null;
  discoveredAt: number;
  mtimeMs?: number;
}

const nameCollator = new Intl.Collator('zh-CN');
const pathCollator = new Intl.Collator();

function compareEntries(a: CatalogEntry, b: CatalogEntry): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && b.pinned) {
    const pa = a.pinnedAt ?? 0; const pb = b.pinnedAt ?? 0;
    if (pa !== pb) return pb - pa;
    const la = a.lastOpened ?? -1; const lb = b.lastOpened ?? -1;
    if (la !== lb) return lb - la;
    const c = nameCollator.compare(a.name, b.name);
    if (c !== 0) return c;
    return pathCollator.compare(a.path, b.path);
  }
  const ar = a.lastOpened !== null; const br = b.lastOpened !== null;
  if (ar !== br) return ar ? -1 : 1;
  if (ar && br) {
    if (a.lastOpened !== b.lastOpened) return (b.lastOpened as number) - (a.lastOpened as number);
    const c = nameCollator.compare(a.name, b.name);
    if (c !== 0) return c;
    return pathCollator.compare(a.path, b.path);
  }
  const c = nameCollator.compare(a.name, b.name);
  if (c !== 0) return c;
  return pathCollator.compare(a.path, b.path);
}

export interface RepoCatalogOptions {
  now?: () => number;
  statTtlMs?: number;
}

interface MergeScanCache {
  signature: string;
  baseKnown: Set<string>;
  known: Set<string>;
  records: StoredDiscovered[];
}

function sameDiscoveredRecords(a: StoredDiscovered[], b: StoredDiscovered[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]; const y = b[i];
    if (x.path !== y.path || x.name !== y.name || x.kind !== y.kind || x.mtimeMs !== y.mtimeMs || x.scanRoot !== y.scanRoot) return false;
  }
  return true;
}

/**
 * 目录视图与置顶/根目录/扫描合并。纯 fs + 同步 read-modify-write；**从不调用 git、不等待扫描**。
 */
export class RepoCatalog {
  readonly registry: RepoRegistry;
  private readonly now: () => number;
  private readonly statTtlMs: number;
  private readonly statCache = new Map<string, { at: number; kind: CatalogEntry['kind'] }>();
  private mergeCache: MergeScanCache | null = null;

  constructor(registry: RepoRegistry, opts: RepoCatalogOptions = {}) {
    this.registry = registry;
    this.now = opts.now ?? (() => Date.now());
    this.statTtlMs = opts.statTtlMs ?? 3000;
  }

  recent(): RecentRepo[] {
    return this.registry.listRecent();
  }

  pinned(): PinnedRepo[] {
    return this.registry.listPinned();
  }

  repos(): ReposResponse {
    return { recent: this.recent(), pinned: this.pinned() };
  }

  /** 合并 recents/pins/discovered，分类并排序；refresh 绕过 stat TTL。 */
  view(refresh = false): RepoCatalogView {
    const recents = this.registry.listRecent();
    const pins = this.registry.listPinned();
    const discovered = this.registry.listDiscovered();
    const map = new Map<string, Acc>();
    const get = (p: string, name?: string): Acc => {
      const key = normKey(p);
      let a = map.get(key);
      if (!a) {
        a = {
          path: normPath(p),
          name: name && name.trim() ? name : path.basename(normPath(p)),
          hasRecent: false, hasPin: false, hasDiscovered: false,
          lastOpened: null, pinnedAt: null, discoveredAt: -1,
        };
        map.set(key, a);
      }
      return a;
    };
    for (const r of recents) {
      const a = get(r.path, r.name);
      a.hasRecent = true;
      a.lastOpened = a.lastOpened === null ? r.lastOpened : Math.max(a.lastOpened, r.lastOpened);
      if (r.name && r.name.trim()) a.name = r.name;
    }
    for (const p of pins) {
      const a = get(p.path, p.name);
      a.hasPin = true;
      a.pinnedAt = a.pinnedAt === null ? p.pinnedAt : Math.max(a.pinnedAt, p.pinnedAt);
      if (p.name && p.name.trim()) a.name = p.name;
    }
    for (const d of discovered) {
      const a = get(d.path, d.name);
      a.hasDiscovered = true;
      if (d.discoveredAt >= a.discoveredAt) {
        a.discoveredAt = d.discoveredAt;
        a.mtimeMs = d.mtimeMs;
      }
      if (d.name && d.name.trim()) a.name = d.name;
    }
    const entries: CatalogEntry[] = [];
    for (const a of map.values()) {
      const kind = this.classify(a.path, refresh);
      const exists = kind !== 'missing';
      const isRepo = kind === 'worktree';
      const pinned = a.hasPin;
      const sources: CatalogSource[] = [];
      if (a.hasPin) sources.push('pinned');
      if (a.hasRecent) sources.push('recent');
      if (a.hasDiscovered) sources.push('discovered');
      const entry: CatalogEntry = {
        path: a.path,
        name: a.name,
        exists,
        isRepo,
        kind,
        bare: kind === 'bare',
        openable: isRepo,
        pinned,
        lastOpened: a.hasRecent ? a.lastOpened : null,
        sources,
      };
      if (pinned && a.pinnedAt !== null) entry.pinnedAt = a.pinnedAt;
      if (a.hasDiscovered && exists && a.mtimeMs !== undefined) entry.mtimeMs = a.mtimeMs;
      entries.push(entry);
    }
    entries.sort(compareEntries);
    const scan = this.scanSnapshot();
    return {
      entries,
      scanRoots: scan.scanRoots,
      scannedAt: scan.scannedAt,
      scanScope: scan.scanScope,
      truncated: scan.truncated,
      errors: scan.errors,
    };
  }

  entry(repoPath: string, refresh = false): CatalogEntry | null {
    const p = normPath(repoPath);
    return this.view(refresh).entries.find((e) => samePath(e.path, p)) ?? null;
  }

  /** 置顶：path 必须是存在的目录且为 worktree 仓库根；否则 400 BAD_REQUEST。 */
  pin(input: unknown): CatalogEntry {
    const p = parsePath(input);
    if (!isDir(p)) throw badRequest(`目录不存在：${p}`);
    if (!resolveRepoPaths(p)) throw badRequest('只能置顶存在的 Git 工作树仓库根目录');
    this.registry.pin(p, path.basename(p), this.now());
    const e = this.entry(p, true);
    if (!e) throw badRequest('置顶失败：条目未进入目录');
    return e;
  }

  /** 幂等；不要求路径存在；返回取消置顶后的条目（可能为 null）。 */
  unpin(input: unknown): CatalogEntry | null {
    const p = parsePath(input);
    this.registry.unpin(p);
    return this.entry(p, true);
  }

  /** remove-recent：recents + pins 都删，discovered 保留。幂等。 */
  forget(input: unknown): void {
    const p = parsePath(input);
    this.registry.forget(p);
  }

  remember(repoPath: string): void {
    this.registry.remember(repoPath);
  }

  /** 精确命中 recents ∪ pins ∪ discovered。 */
  hasRegistered(repoPath: string): boolean {
    return this.registry.isKnown(normPath(repoPath));
  }

  /** 持久化 scanRoots；为空时派生 recents+pins 的父目录（存在、去重、≤5），再无则 [homedir]。不写盘。 */
  effectiveRoots(): string[] {
    const persisted = this.registry.listScanRoots();
    if (persisted.length > 0) return persisted;
    const map = new Map<string, string>();
    for (const p of [...this.registry.listRecent().map((r) => r.path), ...this.registry.listPinned().map((x) => x.path)]) {
      if (map.size >= 5) break;
      const parent = path.dirname(normPath(p));
      if (samePath(parent, p) || !isDir(parent)) continue;
      map.set(normKey(parent), parent);
    }
    if (map.size > 0) return [...map.values()];
    return [os.homedir()];
  }

  /** 扫描用：持久化 roots 为空时派生并写回（≤5，不再校验，父目录必然存在）。返回最终 roots。 */
  ensureScanRoots(): string[] {
    const persisted = this.registry.listScanRoots();
    if (persisted.length > 0) return persisted;
    const derived = this.effectiveRoots();
    this.registry.addScanRoots(derived);
    return this.registry.listScanRoots();
  }

  /** 只校验+合并（不写盘）：供发现服务在占用检查前计算 roots/key。 */
  previewScanRoots(input: unknown): string[] {
    if (!Array.isArray(input)) throw badRequest('roots 必须是目录路径数组');
    const validated = this.validateRootList(input);
    return this.mergeRoots(validated);
  }

  /** 校验并持久化（合并，≤8）；返回全部持久化 roots。错误：BAD_ROOT/ROOT_NOT_ALLOWED/TOO_MANY_ROOTS。 */
  addScanRoots(input: unknown): string[] {
    if (!Array.isArray(input)) throw badRequest('roots 必须是目录路径数组');
    if (input.length === 0) return this.ensureScanRoots();
    const validated = this.validateRootList(input);
    this.mergeRoots(validated);
    return this.registry.addScanRoots(validated);
  }

  private validateRootList(input: unknown[]): string[] {
    const validated: string[] = [];
    const seen = new Set<string>();
    for (const raw of input) {
      const p = validateScanRoot(raw);
      const key = normKey(p);
      if (!seen.has(key)) { seen.add(key); validated.push(p); }
    }
    return validated;
  }

  private mergeRoots(validated: string[]): string[] {
    const merged = [...this.registry.listScanRoots()];
    const keys = new Set(merged.map((r) => normKey(r)));
    for (const p of validated) {
      const key = normKey(p);
      if (!keys.has(key)) { keys.add(key); merged.push(p); }
    }
    if (merged.length > MAX_SCAN_ROOTS) {
      throw badRequestWithCode('TOO_MANY_ROOTS', `扫描根目录过多（最多 ${MAX_SCAN_ROOTS} 个）`);
    }
    return merged;
  }

  /** 移除 root 并删除该 root 的 discovered（recents/pins 不受影响）；幂等。 */
  removeScanRoot(input: unknown): string[] {
    const p = parsePath(input, 'root');
    this.registry.removeScanRoot(p);
    this.registry.removeDiscoveredByRoot(p);
    return this.registry.listScanRoots();
  }

  /** 仅由 RepoDiscoveryService 调用；返回 added（新增进目录的路径数）。replaceAll 用于全盘扫描：成功时整体替换 discovered。 */
  mergeScan(result: RawScanResult, scannedRoots: string[], opts: { replaceAll?: boolean } = {}): number {
    const now = this.now();
    const signature = this.registrySignature();
    const cached = this.mergeCache && this.mergeCache.signature === signature ? this.mergeCache : null;
    // 一次性构造已知集合（recents ∪ pins ∪ discovered），避免逐条记录读盘/线性扫描导致的 O(N^2)。
    let baseKnown: Set<string>;
    let known: Set<string>;
    let existing: StoredDiscovered[];
    if (cached) {
      baseKnown = cached.baseKnown;
      known = cached.known;
      existing = cached.records;
    } else {
      const recents = this.registry.listRecent();
      const pins = this.registry.listPinned();
      existing = this.registry.listDiscovered();
      baseKnown = new Set<string>();
      for (const r of recents) baseKnown.add(normKey(r.path));
      for (const p of pins) baseKnown.add(normKey(p.path));
      known = new Set(baseKnown);
      for (const d of existing) known.add(normKey(d.path));
    }
    const records: StoredDiscovered[] = [];
    const seen = new Set<string>();
    let added = 0;
    for (const r of result.repos as ScannedRepo[]) {
      const p = normPath(r.path);
      const key = normKey(p);
      if (seen.has(key)) continue;
      seen.add(key);
      // 记录前统计：已存在（recent/pin/discovered）则不算新增。
      if (!known.has(key)) added++;
      records.push({
        path: p,
        name: r.name || path.basename(p),
        kind: r.kind === 'bare' ? 'bare' : 'worktree',
        mtimeMs: Number.isFinite(r.mtimeMs) ? r.mtimeMs : 0,
        discoveredAt: now,
        scanRoot: normPath(r.root || path.dirname(p)),
      });
    }
    const fullReplace = result.complete && !result.truncated && opts.replaceAll === true;
    // 目录内容未变且远未触及 1000 上限时跳过整份重写（只刷新内部 discoveredAt，不影响任何对外字段/顺序）。
    if (fullReplace && records.length <= MAX_DISCOVERED && sameDiscoveredRecords(records, existing)) {
      if (!cached) {
        const nextKnown = new Set(baseKnown);
        for (const rec of existing) nextKnown.add(normKey(rec.path));
        this.mergeCache = { signature, baseKnown, known: nextKnown, records: existing };
      }
      return added;
    }
    if (result.complete && !result.truncated) {
      if (opts.replaceAll) this.registry.replaceAllDiscovered(records);
      else this.registry.replaceDiscoveredForRoots(scannedRoots, records);
    }
    else this.registry.upsertDiscovered(records);
    const nextKnown = new Set(baseKnown);
    for (const rec of records) nextKnown.add(normKey(rec.path));
    const nextSignature = this.registrySignature();
    if (nextSignature !== signature) {
      this.mergeCache = { signature: nextSignature, baseKnown, known: nextKnown, records };
    } else {
      this.mergeCache = null;
    }
    return added;
  }

  private registrySignature(): string {
    const stamp = (file: string): string => {
      try {
        const st = fs.statSync(file);
        return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
      } catch { return 'missing'; }
    };
    return `${stamp(this.registry.recentFile)}|${stamp(this.registry.catalogFile)}`;
  }

  markScan(last: StoredLastScan): void {
    this.registry.setLastScan(last);
  }

  scanSnapshot(): { scanRoots: string[]; scannedAt: string | null; scanScope: 'roots' | 'all'; truncated: boolean; errors: ScanError[] } {
    const last = this.registry.getLastScan();
    return {
      scanRoots: this.effectiveRoots(),
      scannedAt: last?.scannedAt ?? null,
      scanScope: last?.scope ?? 'roots',
      truncated: last?.truncated ?? false,
      errors: last ? last.errors.map((e) => ({ ...e })) : [],
    };
  }

  private classify(p: string, refresh: boolean): CatalogEntry['kind'] {
    const key = normKey(p);
    const now = this.now();
    const cached = this.statCache.get(key);
    if (!refresh && cached && now - cached.at < this.statTtlMs) return cached.kind;
    const kind = classifyRepoDir(p);
    if (this.statCache.size >= 2000) {
      const first = this.statCache.keys().next().value;
      if (first !== undefined) this.statCache.delete(first);
    }
    this.statCache.set(key, { at: now, kind });
    return kind;
  }
}
