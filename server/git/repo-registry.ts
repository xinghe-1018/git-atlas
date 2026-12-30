import fs from 'node:fs';
import path from 'node:path';
import { isDir, normKey, normPath, samePath } from './repo-paths.ts';
import type { PinnedRepo, RecentRepo, ScanError, ScanScope } from '../../shared/types.ts';

export const MAX_RECENT = 50;
export const MAX_DISCOVERED = 1000;
export const MAX_STORED_SCAN_ERRORS = 20;

export interface StoredPin { path: string; name: string; pinnedAt: number }
export interface StoredDiscovered {
  path: string;
  name: string;
  kind: 'worktree' | 'bare';
  mtimeMs: number;
  discoveredAt: number;
  scanRoot: string;
}
export interface StoredLastScan {
  scannedAt: string;
  complete: boolean;
  truncated: boolean;
  errors: ScanError[];
  /** 扫描范围；旧数据缺省按 roots 处理。 */
  scope?: ScanScope;
}
export interface CatalogFileV2 {
  version: 2;
  pinned: StoredPin[];
  discovered: StoredDiscovered[];
  scanRoots: string[];
  lastScan: StoredLastScan | null;
}

const warnedFiles = new Set<string>();

/** 同目录临时文件 + rename 的原子写；失败清理 tmp 并只告警一次（不打印内容）。 */
export function writeJsonAtomicSync(file: string, value: unknown): boolean {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (!warnedFiles.has(file)) {
      warnedFiles.add(file);
      const code = (err as NodeJS.ErrnoException)?.code;
      console.warn(`[git-atlas] 无法写入状态文件 ${file}${code ? ` (${code})` : ''}`);
    }
    return false;
  }
}

function emptyCatalog(): CatalogFileV2 {
  return { version: 2, pinned: [], discovered: [], scanRoots: [], lastScan: null };
}

function sanitizeRecent(raw: unknown): RecentRepo[] {
  if (!Array.isArray(raw)) return [];
  const map = new Map<string, RecentRepo>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || !r.path.trim() || typeof r.lastOpened !== 'number' || !Number.isFinite(r.lastOpened)) continue;
    const p = normPath(r.path);
    const name = typeof r.name === 'string' && r.name.trim() ? r.name : path.basename(p);
    const key = normKey(p);
    const prev = map.get(key);
    if (!prev || r.lastOpened > prev.lastOpened) map.set(key, { path: p, name, lastOpened: r.lastOpened });
  }
  return [...map.values()].sort((a, b) => b.lastOpened - a.lastOpened).slice(0, MAX_RECENT);
}

function sanitizePins(raw: unknown): StoredPin[] {
  if (!Array.isArray(raw)) return [];
  const map = new Map<string, StoredPin>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || !r.path.trim() || typeof r.pinnedAt !== 'number' || !Number.isFinite(r.pinnedAt)) continue;
    const p = normPath(r.path);
    const name = typeof r.name === 'string' && r.name.trim() ? r.name : path.basename(p);
    const key = normKey(p);
    const prev = map.get(key);
    if (!prev || r.pinnedAt > prev.pinnedAt) map.set(key, { path: p, name, pinnedAt: r.pinnedAt });
  }
  return [...map.values()].sort((a, b) => b.pinnedAt - a.pinnedAt);
}

function sanitizeDiscovered(raw: unknown): StoredDiscovered[] {
  if (!Array.isArray(raw)) return [];
  const map = new Map<string, StoredDiscovered>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || !r.path.trim()) continue;
    if (r.kind !== 'worktree' && r.kind !== 'bare') continue;
    const p = normPath(r.path);
    const name = typeof r.name === 'string' && r.name.trim() ? r.name : path.basename(p);
    const mtimeMs = typeof r.mtimeMs === 'number' && Number.isFinite(r.mtimeMs) ? r.mtimeMs : 0;
    const discoveredAt = typeof r.discoveredAt === 'number' && Number.isFinite(r.discoveredAt) ? r.discoveredAt : 0;
    const scanRoot = typeof r.scanRoot === 'string' && r.scanRoot.trim() ? normPath(r.scanRoot) : path.dirname(p);
    const rec: StoredDiscovered = { path: p, name, kind: r.kind, mtimeMs, discoveredAt, scanRoot };
    const key = normKey(p);
    const prev = map.get(key);
    if (!prev || discoveredAt >= prev.discoveredAt) map.set(key, rec);
  }
  return [...map.values()];
}

function sanitizeRoots(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const map = new Map<string, string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || !path.isAbsolute(item)) continue;
    const p = normPath(item);
    // 不存在的根（被删/卸载）在加载时丢弃；其 discovered 记录保留，下次扫描自然处理。
    if (!isDir(p)) continue;
    map.set(normKey(p), p);
  }
  return [...map.values()];
}

function sanitizeErrors(raw: unknown): ScanError[] {
  if (!Array.isArray(raw)) return [];
  const out: ScanError[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || typeof r.message !== 'string') continue;
    out.push({ path: r.path, message: r.message.slice(0, 300) });
    if (out.length >= MAX_STORED_SCAN_ERRORS) break;
  }
  return out;
}

function sanitizeLastScan(raw: unknown): StoredLastScan | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.scannedAt !== 'string' || !r.scannedAt) return null;
  return {
    scannedAt: r.scannedAt,
    complete: r.complete === true,
    truncated: r.truncated === true,
    errors: sanitizeErrors(r.errors),
    ...(r.scope === 'all' || r.scope === 'roots' ? { scope: r.scope } : {}),
  };
}

function sanitizeCatalog(parsed: Record<string, unknown>): CatalogFileV2 {
  return {
    version: 2,
    pinned: sanitizePins(parsed.pinned),
    discovered: sanitizeDiscovered(parsed.discovered),
    scanRoots: sanitizeRoots(parsed.scanRoots),
    lastScan: sanitizeLastScan(parsed.lastScan),
  };
}

function isCatalogShape(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>).version === 2;
}

/**
 * 持久化注册表：`repos.json`（v1 数组，recents 唯一真相，≤50）＋ `catalog.json`（v2 对象：pin/discovered/roots/lastScan）。
 * 所有方法同步 read-modify-write；每次调用读盘，旧版本/外部修改立即可见。
 */
export class RepoRegistry {
  readonly stateDir: string;
  readonly recentFile: string;
  readonly catalogFile: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.recentFile = path.join(stateDir, 'repos.json');
    this.catalogFile = path.join(stateDir, 'catalog.json');
  }

  // ---------- recents (repos.json, v1) ----------
  listRecent(): RecentRepo[] {
    return sanitizeRecent(this.readRecentRaw()).map((r) => ({ ...r, exists: isDir(r.path) }));
  }

  remember(repoPath: string, now: number = Date.now()): void {
    const p = normPath(repoPath);
    const list = sanitizeRecent(this.readRecentRaw()).filter((r) => !samePath(r.path, p));
    list.unshift({ path: p, name: path.basename(p), lastOpened: now });
    writeJsonAtomicSync(this.recentFile, list.slice(0, MAX_RECENT));
  }

  /** 删除 recent + pin；discovered 保留。 */
  forget(repoPath: string): void {
    const p = normPath(repoPath);
    const list = sanitizeRecent(this.readRecentRaw()).filter((r) => !samePath(r.path, p));
    writeJsonAtomicSync(this.recentFile, list.slice(0, MAX_RECENT));
    this.unpin(p);
  }

  // ---------- pins (catalog.json) ----------
  listPinned(): PinnedRepo[] {
    return this.readCatalog().data.pinned.map((p) => ({ ...p }));
  }

  pin(repoPath: string, name: string, now: number = Date.now()): StoredPin {
    const p = normPath(repoPath);
    const cat = this.readCatalog().data;
    const pinned = cat.pinned.filter((x) => !samePath(x.path, p));
    const stored: StoredPin = { path: p, name: name || path.basename(p), pinnedAt: now };
    pinned.push(stored);
    cat.pinned = pinned;
    this.writeCatalog(cat);
    return { ...stored };
  }

  unpin(repoPath: string): boolean {
    const p = normPath(repoPath);
    const cat = this.readCatalog().data;
    const next = cat.pinned.filter((x) => !samePath(x.path, p));
    if (next.length === cat.pinned.length) return false;
    cat.pinned = next;
    this.writeCatalog(cat);
    return true;
  }

  // ---------- discovered (catalog.json) ----------
  listDiscovered(): StoredDiscovered[] {
    return this.readCatalog().data.discovered.map((d) => ({ ...d }));
  }

  /** 全量替换某些 root 下的 discovered（仅 complete && !truncated 的扫描）。 */
  replaceDiscoveredForRoots(roots: string[], records: StoredDiscovered[]): void {
    if (roots.length === 0) return;
    const cat = this.readCatalog().data;
    const rootKeys = new Set(roots.map((r) => normKey(r)));
    const kept = cat.discovered.filter((d) => !rootKeys.has(normKey(d.scanRoot)));
    const map = new Map(kept.map((d) => [normKey(d.path), d]));
    for (const rec of records) map.set(normKey(rec.path), this.normalizeDiscovered(rec));
    cat.discovered = [...map.values()];
    this.capDiscovered(cat);
    this.writeCatalog(cat);
  }

  /** 仅 upsert（预算截断的扫描），不删除已有记录。 */
  upsertDiscovered(records: StoredDiscovered[]): void {
    if (records.length === 0) return;
    const cat = this.readCatalog().data;
    const map = new Map(cat.discovered.map((d) => [normKey(d.path), d]));
    for (const rec of records) map.set(normKey(rec.path), this.normalizeDiscovered(rec));
    cat.discovered = [...map.values()];
    this.capDiscovered(cat);
    this.writeCatalog(cat);
  }

  /** 全盘扫描成功完成：用本次结果整体替换 discovered（不保留盘符根以外的旧记录）。 */
  replaceAllDiscovered(records: StoredDiscovered[]): void {
    const cat = this.readCatalog().data;
    const map = new Map<string, StoredDiscovered>();
    for (const rec of records) map.set(normKey(rec.path), this.normalizeDiscovered(rec));
    cat.discovered = [...map.values()];
    this.capDiscovered(cat);
    this.writeCatalog(cat);
  }

  removeDiscoveredByRoot(root: string): void {
    const cat = this.readCatalog().data;
    const next = cat.discovered.filter((d) => !samePath(d.scanRoot, root));
    if (next.length === cat.discovered.length) return;
    cat.discovered = next;
    this.writeCatalog(cat);
  }

  // ---------- roots / lastScan (catalog.json) ----------
  listScanRoots(): string[] {
    return [...this.readCatalog().data.scanRoots];
  }

  addScanRoots(roots: string[]): string[] {
    const cat = this.readCatalog().data;
    const map = new Map<string, string>(cat.scanRoots.map((r) => [normKey(r), r]));
    let changed = false;
    for (const r of roots) {
      const p = normPath(r);
      const key = normKey(p);
      if (!map.has(key)) { map.set(key, p); changed = true; }
    }
    if (changed) { cat.scanRoots = [...map.values()]; this.writeCatalog(cat); }
    return [...map.values()];
  }

  removeScanRoot(root: string): string[] {
    const cat = this.readCatalog().data;
    const next = cat.scanRoots.filter((r) => !samePath(r, root));
    if (next.length !== cat.scanRoots.length) { cat.scanRoots = next; this.writeCatalog(cat); }
    return [...next];
  }

  getLastScan(): StoredLastScan | null {
    const last = this.readCatalog().data.lastScan;
    return last ? { ...last, errors: last.errors.map((e) => ({ ...e })) } : null;
  }

  setLastScan(last: StoredLastScan): void {
    const cat = this.readCatalog().data;
    cat.lastScan = {
      scannedAt: last.scannedAt,
      complete: last.complete === true,
      truncated: last.truncated === true,
      errors: sanitizeErrors(last.errors),
      ...(last.scope === 'all' || last.scope === 'roots' ? { scope: last.scope } : {}),
    };
    this.writeCatalog(cat);
  }

  /** recents ∪ pins ∪ discovered 的精确路径判定（samePath）。 */
  isKnown(repoPath: string): boolean {
    const p = normPath(repoPath);
    if (this.readRecentRaw().some((r) => samePath(r.path, p))) return true;
    const cat = this.readCatalog().data;
    if (cat.pinned.some((x) => samePath(x.path, p))) return true;
    if (cat.discovered.some((x) => samePath(x.path, p))) return true;
    return false;
  }

  // ---------- internals ----------
  private readRecentRaw(): RecentRepo[] {
    try {
      const raw = fs.readFileSync(this.recentFile, 'utf8');
      return sanitizeRecent(JSON.parse(raw));
    } catch { return []; }
  }

  private readCatalog(): { data: CatalogFileV2; corrupt: boolean } {
    let text: string;
    try {
      text = fs.readFileSync(this.catalogFile, 'utf8');
    } catch {
      return { data: emptyCatalog(), corrupt: false };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isCatalogShape(parsed)) return { data: emptyCatalog(), corrupt: true };
      return { data: sanitizeCatalog(parsed), corrupt: false };
    } catch {
      return { data: emptyCatalog(), corrupt: true };
    }
  }

  private writeCatalog(data: CatalogFileV2): void {
    // 损坏文件不立即覆盖：下一次写前重命名为 .corrupt-<ts>（只保留最近 1 份）。
    try {
      const existing = fs.readFileSync(this.catalogFile, 'utf8');
      let corrupt = false;
      try {
        const parsed: unknown = JSON.parse(existing);
        if (!isCatalogShape(parsed)) corrupt = true;
      } catch { corrupt = true; }
      if (corrupt) {
        const dir = path.dirname(this.catalogFile);
        const base = path.basename(this.catalogFile) + '.corrupt-';
        try {
          for (const name of fs.readdirSync(dir)) {
            if (name.startsWith(base)) { try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* ignore */ } }
          }
          fs.renameSync(this.catalogFile, path.join(dir, `${base}${Date.now()}`));
        } catch { /* 备份失败不阻塞写入 */ }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') { /* 读取失败：直接原子覆盖 */ }
    }
    writeJsonAtomicSync(this.catalogFile, data);
  }

  private normalizeDiscovered(rec: StoredDiscovered): StoredDiscovered {
    const p = normPath(rec.path);
    return {
      path: p,
      name: rec.name || path.basename(p),
      kind: rec.kind === 'bare' ? 'bare' : 'worktree',
      mtimeMs: Number.isFinite(rec.mtimeMs) ? rec.mtimeMs : 0,
      discoveredAt: Number.isFinite(rec.discoveredAt) ? rec.discoveredAt : Date.now(),
      scanRoot: normPath(rec.scanRoot || path.dirname(p)),
    };
  }

  /** ≤1000：超出时按 discoveredAt 升序淘汰既不在 recents 也不在 pinned 的最旧记录。 */
  private capDiscovered(cat: CatalogFileV2): void {
    if (cat.discovered.length <= MAX_DISCOVERED) return;
    const protectedKeys = new Set<string>([
      ...sanitizeRecent(this.readRecentRaw()).map((r) => normKey(r.path)),
      ...cat.pinned.map((p) => normKey(p.path)),
    ]);
    const sorted = [...cat.discovered].sort((a, b) => a.discoveredAt - b.discoveredAt);
    let remove = cat.discovered.length - MAX_DISCOVERED;
    const drop = new Set<string>();
    for (const d of sorted) {
      if (remove <= 0) break;
      const key = normKey(d.path);
      if (protectedKeys.has(key)) continue;
      drop.add(key);
      remove--;
    }
    if (remove > 0) {
      for (const d of sorted) {
        if (remove <= 0) break;
        const key = normKey(d.path);
        if (drop.has(key)) continue;
        drop.add(key);
        remove--;
      }
    }
    cat.discovered = cat.discovered.filter((d) => !drop.has(normKey(d.path)));
  }
}
