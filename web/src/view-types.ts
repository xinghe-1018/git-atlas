import type { RepoInfo, WorktreeStatus } from '@shared/types';

export type ViewKey = 'working' | 'history' | 'insights' | 'project-compare' | 'branches' | 'remotes' | 'tags' | 'stash' | 'conflicts' | 'tools' | 'journal';

export interface ViewProps {
  repo: string;
  info: RepoInfo;
  /** 首屏快照里的工作区状态；由 App 单次拉取后下发，视图不再重复请求 /api/worktree/status。 */
  status: WorktreeStatus | null;
  revision: number;
  refresh: () => void;
  navigate: (v: ViewKey) => void;
}
