/**
 * Zero-dependency keyed query cache: stale-while-revalidate, AbortController,
 * request-sequence guard, in-flight dedupe, prefix invalidation and bounded LRU.
 *
 * Keys are built from (repo, kind, ref, path, range, args); callers can invalidate
 * by repo or by the prefix produced by `keyPrefix`.
 */

export interface QueryKeyParts {
  repo?: string | null;
  kind: string;
  ref?: string | null;
  path?: string | null;
  range?: { offset?: number; limit?: number } | null;
  args?: Record<string, unknown> | null;
}

function encodePart(value: unknown): string {
  if (value === null || value === undefined) return '';
  return encodeURIComponent(String(value));
}

function stableArgs(args: Record<string, unknown> | null | undefined): string {
  if (!args) return '';
  const keys = Object.keys(args).filter((k) => args[k] !== undefined).sort();
  if (keys.length === 0) return '';
  return JSON.stringify(keys.map((k) => [k, args[k]]));
}

/** Prefix matching every key cached for one repository. */
export function repoKeyPrefix(repo: string): string {
  return encodePart(repo) + '|';
}

/** Prefix matching keys sharing repo/kind/ref/path (args ignored). */
export function keyPrefix(parts: Pick<QueryKeyParts, 'repo' | 'kind' | 'ref' | 'path'>): string {
  return [
    encodePart(parts.repo),
    encodePart(parts.kind),
    encodePart(parts.ref),
    encodePart(parts.path),
  ].join('|') + '|';
}

export function buildQueryKey(parts: QueryKeyParts): string {
  const range = parts.range && (parts.range.offset !== undefined || parts.range.limit !== undefined)
    ? `${parts.range.offset ?? 0}:${parts.range.limit ?? ''}`
    : '';
  return [
    encodePart(parts.repo),
    encodePart(parts.kind),
    encodePart(parts.ref),
    encodePart(parts.path),
    encodePart(range),
    encodePart(stableArgs(parts.args)),
  ].join('|');
}

export const DEFAULT_STALE_MS = 30_000;

export interface QuerySnapshot<T> {
  data: T | undefined;
  error: unknown;
  hasData: boolean;
  fetching: boolean;
  stale: boolean;
  updatedAt: number;
}

export interface QueryEntry<T = unknown> {
  key: string;
  data: T | undefined;
  hasData: boolean;
  error: unknown;
  stale: boolean;
  fetching: boolean;
  updatedAt: number;
  lastUsed: number;
  size: number;
  seq: number;
  inFlight: { seq: number; promise: Promise<unknown>; controller: AbortController } | null;
}

function abortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function estimateSize(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

export interface QueryClientOptions {
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

export class QueryClient {
  private entries = new Map<string, QueryEntry>();
  private listeners = new Map<string, Set<() => void>>();
  private now: () => number;
  private maxEntries: number;
  private maxBytes: number;
  private totalBytes = 0;
  private clock = 0;

  constructor(opts: QueryClientOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? 150);
    this.maxBytes = Math.max(1, opts.maxBytes ?? 3_000_000);
    this.now = opts.now ?? (() => Date.now());
  }

  private createEntry(key: string): QueryEntry {
    return {
      key, data: undefined, hasData: false, error: undefined, stale: true,
      fetching: false, updatedAt: 0, lastUsed: ++this.clock, size: 0, seq: 0, inFlight: null,
    };
  }

  peek<T = unknown>(key: string, staleTime = DEFAULT_STALE_MS): QuerySnapshot<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    return {
      data: entry.data as T | undefined,
      error: entry.error,
      hasData: entry.hasData,
      fetching: entry.fetching,
      stale: !entry.hasData || entry.stale || this.now() - entry.updatedAt >= staleTime,
      updatedAt: entry.updatedAt,
    };
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  stats(): { entries: number; bytes: number; inFlight: number } {
    let inFlight = 0;
    for (const entry of this.entries.values()) if (entry.inFlight) inFlight++;
    return { entries: this.entries.size, bytes: this.totalBytes, inFlight };
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  private notify(key: string): void {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const listener of Array.from(set)) {
      try { listener(); } catch { /* listener errors must not break the cache */ }
    }
  }

  private start<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let entry = this.entries.get(key);
    if (!entry) { entry = this.createEntry(key); this.entries.set(key, entry); }
    if (entry.inFlight) return entry.inFlight.promise as Promise<T>;
    entry.lastUsed = ++this.clock;
    const seq = ++entry.seq;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    entry.fetching = true;
    const promise = (async () => {
      try {
        const data = await fetcher(controller.signal);
        if (entry.seq !== seq || controller.signal.aborted) throw abortError();
        const oldSize = entry.size;
        entry.data = data;
        entry.hasData = true;
        entry.error = undefined;
        entry.stale = false;
        entry.updatedAt = this.now();
        entry.size = estimateSize(data);
        this.totalBytes += entry.size - oldSize;
        return data;
      } catch (err) {
        if (entry.seq !== seq || controller.signal.aborted) throw isAbortError(err) ? err : abortError();
        entry.error = err;
        throw err;
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (entry.seq === seq) {
          entry.inFlight = null;
          entry.fetching = false;
          this.trim(entry.key);
          this.notify(key);
        }
      }
    })();
    entry.inFlight = { seq, promise, controller };
    this.notify(key);
    return promise;
  }

  /**
   * SWR read. Fresh cache resolves immediately. Stale cache resolves immediately and
   * refreshes in the background. Missing cache waits for the network. Concurrent calls
   * for the same key share one in-flight request.
   */
  fetch<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, opts: { staleTime?: number; force?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const staleTime = opts.staleTime ?? DEFAULT_STALE_MS;
    if (opts.signal?.aborted) return Promise.reject(abortError());
    const entry = this.entries.get(key);
    if (entry) entry.lastUsed = ++this.clock;
    if (entry?.hasData) {
      const isStale = opts.force || entry.stale || this.now() - entry.updatedAt >= staleTime;
      if (isStale && !entry.inFlight) {
        const promise = this.start(key, fetcher, opts.signal);
        void promise.catch(() => { /* surfaced via snapshot */ });
      }
      return Promise.resolve(entry.data as T);
    }
    const promise = this.start(key, fetcher, opts.signal);
    void promise.catch(() => { /* surfaced via snapshot or awaiter */ });
    return promise;
  }

  /** Force a network read; joins an in-flight request. Old responses are discarded by seq/abort. */
  revalidate<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, opts: { signal?: AbortSignal } = {}): Promise<T> {
    if (opts.signal?.aborted) return Promise.reject(abortError());
    const entry = this.entries.get(key);
    if (entry?.inFlight) return entry.inFlight.promise as Promise<T>;
    const promise = this.start(key, fetcher, opts.signal);
    void promise.catch(() => { /* surfaced via snapshot or awaiter */ });
    return promise;
  }

  set<T>(key: string, data: T): void {
    let entry = this.entries.get(key);
    if (!entry) { entry = this.createEntry(key); this.entries.set(key, entry); }
    const oldSize = entry.size;
    entry.data = data;
    entry.hasData = true;
    entry.error = undefined;
    entry.stale = false;
    entry.updatedAt = this.now();
    entry.size = estimateSize(data);
    entry.lastUsed = ++this.clock;
    this.totalBytes += entry.size - oldSize;
    this.trim(entry.key);
    this.notify(key);
  }

  /** Mark every entry whose key starts with `prefix` stale and abort its in-flight request. */
  invalidate(prefix: string): number {
    let count = 0;
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      count++;
      entry.seq++;
      if (entry.inFlight) { entry.inFlight.controller.abort(); entry.inFlight = null; }
      entry.fetching = false;
      entry.stale = true;
      entry.error = undefined;
      this.notify(key);
    }
    return count;
  }

  invalidateKey(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.seq++;
    if (entry.inFlight) { entry.inFlight.controller.abort(); entry.inFlight = null; }
    entry.fetching = false;
    entry.stale = true;
    entry.error = undefined;
    this.notify(key);
  }

  /** Drop every entry for a repository (used when closing/switching repos). */
  clear(repo?: string): void {
    const prefix = repo === undefined ? null : repoKeyPrefix(repo);
    const keys: string[] = [];
    for (const key of this.entries.keys()) {
      if (prefix === null || key.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      entry.seq++;
      if (entry.inFlight) { entry.inFlight.controller.abort(); entry.inFlight = null; }
      this.totalBytes -= entry.size;
      this.entries.delete(key);
      this.notify(key);
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private trim(protectedKey?: string): void {
    let guard = this.entries.size + 4;
    while ((this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) && guard-- > 0) {
      let victim: QueryEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.inFlight || entry.key === protectedKey) continue;
        if (!victim || entry.lastUsed < victim.lastUsed) victim = entry;
      }
      if (!victim) break;
      this.totalBytes -= victim.size;
      this.entries.delete(victim.key);
      this.notify(victim.key);
    }
    // A single oversized value is never retained: drop it if it alone breaks the budget.
    if (protectedKey) {
      const own = this.entries.get(protectedKey);
      if (own && own.size > this.maxBytes) {
        this.totalBytes -= own.size;
        this.entries.delete(protectedKey);
        this.notify(protectedKey);
      }
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }
}

/** App-wide cache singleton; views may pass their own client in tests. */
export const queryClient = new QueryClient();
