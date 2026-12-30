import { createHash } from 'node:crypto';

/** 读侧字节型 LRU：缓存 JSON 序列化后的 git 只读结果（log 页 / 提交详情 / 文件 diff / blame）。 */
const MAX_BYTES = Math.max(1024 * 1024, Number(process.env.GIT_ATLAS_CACHE_BYTES) || 64 * 1024 * 1024);

interface CacheEntry { payload: string; bytes: number; }

const entries = new Map<string, CacheEntry>();
let totalBytes = 0;
let hits = 0;
let misses = 0;
let evictions = 0;

export function cacheKey(parts: unknown): string {
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

export function cacheGet<T>(key: string): T | undefined {
  const e = entries.get(key);
  if (!e) { misses += 1; return undefined; }
  // 命中后移到队尾（Map 保持插入顺序，最旧的在最前）。
  entries.delete(key);
  entries.set(key, e);
  hits += 1;
  return JSON.parse(e.payload) as T;
}

export function cacheSet(key: string, value: unknown): void {
  if (entries.has(key)) {
    totalBytes -= entries.get(key)!.bytes;
    entries.delete(key);
  }
  const payload = JSON.stringify(value);
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > MAX_BYTES) return; // 单个条目大于预算时直接不缓存，避免挤空整个缓存。
  entries.set(key, { payload, bytes });
  totalBytes += bytes;
  while (totalBytes > MAX_BYTES && entries.size > 0) {
    const oldest = entries.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const old = entries.get(oldest)!;
    entries.delete(oldest);
    totalBytes -= old.bytes;
    evictions += 1;
  }
}

/** 只探测是否存在且未过期，不改变命中/未命中计数（用于“索引已热则走索引，冷则先走快速路径”）。 */
export function peekCache<T>(key: string): T | undefined {
  const e = entries.get(key);
  if (!e) return undefined;
  return JSON.parse(e.payload) as T;
}

export function clearReadCache(): void {
  entries.clear();
  totalBytes = 0;
}

export function cacheStats(): { entries: number; bytes: number; maxBytes: number; hits: number; misses: number; evictions: number; hitRate: number } {
  const total = hits + misses;
  return { entries: entries.size, bytes: totalBytes, maxBytes: MAX_BYTES, hits, misses, evictions, hitRate: total ? Number((hits / total).toFixed(3)) : 0 };
}

/** 绕过缓存执行一次只读加载（带 single-flight 合并同 key 并发请求），失败不缓存。 */
const inflight = new Map<string, Promise<unknown>>();
export async function cachedLoad<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cacheGet<T>(key);
  if (hit !== undefined) return hit;
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const p = load().then((value) => { cacheSet(key, value); return value; }).finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}
