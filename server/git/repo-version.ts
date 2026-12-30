import { normKey } from './repo-paths.ts';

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
  return next;
}
