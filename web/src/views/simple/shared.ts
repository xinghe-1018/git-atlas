import type { CommitFile, FileStatus, RepoInfo, WorktreeStatus } from '@shared/types';
import { ApiError, errorText } from '../../api';
import type { ViewKey } from '../../view-types';

export interface SimpleViewProps {
  repo: string;
  info: RepoInfo;
  status: WorktreeStatus | null;
  revision: number;
  refresh: () => void;
  openPro: (view?: ViewKey) => void;
}

export interface PlainError {
  title: string;
  detail?: string;
}

/** 把 Git / 接口错误翻成一句日常中文，原始信息收进「详情」。 */
export function plainError(err: unknown, fallback: string): PlainError {
  // 匹配要连 detail 一起看：push 被拒绝等关键行常常在 git 输出的后几行，
  // errorText 只拼了第一行，单独用它会退化成兜底文案。
  const raw = ((errorText(err) || '') + ' ' + (err instanceof ApiError ? err.detail || '' : '')).trim();
  let title = fallback;
  if (/rejected|non-fast-forward|fetch first|behind/i.test(raw)) {
    title = '网上有更新的内容，先下载再上传。';
  } else if (/could not resolve host|unable to access|failed to connect|timed out|network is unreachable|connection refused|Failed to fetch/i.test(raw)) {
    title = '连不上网络，请检查后再试。';
  } else if (/Authentication failed|could not read Username|Permission denied|403|401|access denied/i.test(raw)) {
    title = '登录失败，请检查账号或权限。';
  } else if (/conflict/i.test(raw)) {
    title = '两边改到了同一处，需要先解决冲突。';
  } else if (/not a git repository/i.test(raw)) {
    title = '这个文件夹不是项目。';
  } else if (/nothing to commit|no changes added/i.test(raw)) {
    title = '没有新的修改需要保存。';
  } else if (/Please tell me who you are|unable to auto-detect email|empty ident/i.test(raw)) {
    title = '还没有设置名字和邮箱，请到专业模式里设置。';
  } else if (/no upstream|has no upstream|no tracking/i.test(raw)) {
    title = '还没有连接到网上。';
  } else if (/already exists|could not read from remote repository/i.test(raw)) {
    title = '找不到网上的项目，或还没有连接好。';
  }
  const full = err instanceof ApiError && err.detail ? err.detail : raw;
  return { title, detail: full && full !== title ? full : undefined };
}

export type PlainTone = 'mod' | 'add' | 'del' | 'conf' | 'other';

export function filePlainStatus(f: FileStatus): { label: string; tone: PlainTone } {
  if (f.conflicted) return { label: '冲突', tone: 'conf' };
  if (f.untracked || f.indexCode === 'A') return { label: '新增', tone: 'add' };
  if (f.indexCode === 'D' || f.worktreeCode === 'D') return { label: '删除', tone: 'del' };
  if (f.indexCode === 'R' || f.worktreeCode === 'R') return { label: '改名', tone: 'other' };
  return { label: '修改', tone: 'mod' };
}

export function commitFilePlainStatus(status: CommitFile['status']): { label: string; tone: PlainTone } {
  switch (status) {
    case 'A': return { label: '新增', tone: 'add' };
    case 'D': return { label: '删除', tone: 'del' };
    case 'R': return { label: '改名', tone: 'other' };
    case 'C': return { label: '复制', tone: 'other' };
    default: return { label: '修改', tone: 'mod' };
  }
}

const OP_WORD: Record<string, string> = {
  merge: '合并',
  rebase: '变基',
  'cherry-pick': '复制提交',
  revert: '撤销提交',
  am: '应用补丁',
};

export function operationWord(type: string): string {
  return OP_WORD[type] || '操作';
}

export function opContinueLabel(type: string): string {
  if (type === 'merge') return '完成合并';
  if (type === 'rebase') return '继续变基';
  return '继续';
}

export function opAbortLabel(type: string): string {
  if (type === 'merge') return '取消合并';
  if (type === 'rebase') return '取消变基';
  return '取消这次操作';
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** 没填说明时的默认保存名，例如「保存修改 · 12月30日 14:30」。 */
export function autoCommitMessage(date = new Date()): string {
  return '保存修改 · ' + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}
