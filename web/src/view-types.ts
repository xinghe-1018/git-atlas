import type { RepoInfo } from '@shared/types';

export type ViewKey = 'working' | 'history' | 'branches' | 'remotes' | 'tags' | 'stash' | 'conflicts' | 'tools' | 'journal';

export interface ViewProps {
  repo: string;
  info: RepoInfo;
  revision: number;
  refresh: () => void;
  navigate: (v: ViewKey) => void;
}
