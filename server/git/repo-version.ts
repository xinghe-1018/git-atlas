import { normKey } from './repo-paths.ts';
import { invalidateActor } from './actor.ts';

// 每个仓库一个内存版本号：任何经 runGit 执行的写命令完成（或失败）时递增。
// 快照/元数据缓存据此判断是否可以复用，避免依赖文件 mtime 的精度问题。
const versions = new Map<string, number>();

export function repoVersion(repo: string): number {
  return versions.get(normKey(repo)) ?? 0;
}

export function bumpRepoVersion(repo: string): number {
  const key = normKey(repo);
  const next = (versions.get(key) ?? 0) + 1;
  versions.set(key, next);
  // 任何写 git 命令成功后同步递增分区版本（status/refs/ops/logHead/meta 统一失效，避免漏声明）。
  invalidateActor(repo);
  return next;
}
