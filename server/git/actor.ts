import { normKey, normPath } from './repo-paths.ts';

export type PartitionKey = 'status' | 'refs' | 'ops' | 'logHead' | 'meta';
export const PARTITION_KEYS: PartitionKey[] = ['status', 'refs', 'ops', 'logHead', 'meta'];

export interface ActorPartitions {
  status: number;
  refs: number;
  ops: number;
  logHead: number;
  meta: number;
}

export interface ActorState {
  repo: string;
  partitions: ActorPartitions;
  /** 分区版本向量哈希；客户端可用 expectedVersion 做前置校验。 */
  version: string;
  updatedAt: number;
  watcherEvents: number;
}

interface Actor {
  repo: string;
  partitions: ActorPartitions;
  version: string;
  updatedAt: number;
  watcherEvents: number;
}

// 每仓库一个内存 Actor（按 LRU 控制在 64 个）；分区版本单调递增，不依赖 mtime 精度。
const MAX_ACTORS = Math.max(8, Number(process.env.GIT_ATLAS_ACTOR_LIMIT) || 64);
const actors = new Map<string, Actor>();

function hashVector(repo: string, p: ActorPartitions): string {
  // 稳定短指纹：不引入 crypto 也能保证变化可见；仅用于前端/前置条件比较。
  let h = 2166136261;
  const s = repo + '|' + PARTITION_KEYS.map((k) => k + ':' + p[k]).join(',');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + '-' + PARTITION_KEYS.reduce((n, k) => n + p[k], 0).toString(16);
}

function touch(key: string, repo: string): Actor {
  let a = actors.get(key);
  if (a) {
    actors.delete(key);
    actors.set(key, a);
    return a;
  }
  a = { repo, partitions: { status: 0, refs: 0, ops: 0, logHead: 0, meta: 0 }, version: '', updatedAt: Date.now(), watcherEvents: 0 };
  a.version = hashVector(repo, a.partitions);
  actors.set(key, a);
  while (actors.size > MAX_ACTORS) {
    const oldest = actors.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    actors.delete(oldest);
  }
  return a;
}

function normalize(repo: string): { key: string; path: string } {
  const path = normPath(repo);
  return { key: normKey(path), path };
}

/** 纯读取：未打开过的仓库返回 0 版本（不创建 Actor，避免扫描/目录请求放大内存）。 */
export function actorState(repo: string): ActorState {
  const { key, path } = normalize(repo);
  const a = actors.get(key);
  if (!a) {
    const partitions: ActorPartitions = { status: 0, refs: 0, ops: 0, logHead: 0, meta: 0 };
    return { repo: path, partitions, version: hashVector(path, partitions), updatedAt: 0, watcherEvents: 0 };
  }
  return { repo: a.repo, partitions: { ...a.partitions }, version: a.version, updatedAt: a.updatedAt, watcherEvents: a.watcherEvents };
}

/** 失效指定分区（默认全部），递增版本并返回最新状态。 */
export function invalidateActor(repo: string, parts: PartitionKey[] = PARTITION_KEYS): ActorState {
  const { key, path } = normalize(repo);
  const a = touch(key, path);
  for (const p of parts) a.partitions[p] += 1;
  a.version = hashVector(path, a.partitions);
  a.updatedAt = Date.now();
  return { repo: a.repo, partitions: { ...a.partitions }, version: a.version, updatedAt: a.updatedAt, watcherEvents: a.watcherEvents };
}

export function noteWatcherEvent(repo: string): ActorState {
  const { key, path } = normalize(repo);
  const a = touch(key, path);
  a.watcherEvents += 1;
  a.updatedAt = Date.now();
  return { repo: a.repo, partitions: { ...a.partitions }, version: a.version, updatedAt: a.updatedAt, watcherEvents: a.watcherEvents };
}

export function actorStats(): { count: number; limit: number } {
  return { count: actors.size, limit: MAX_ACTORS };
}

export function resetActors(): void {
  actors.clear();
}
