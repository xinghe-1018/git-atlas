import type { CommitFile, FileStatus, RepoInfo, WorktreeStatus } from '@shared/types';
import { ApiError, errorText, isWriteBusyError } from '../../api';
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
  /** 给错误区的下一步按钮用：身份缺失 / 远端有更新 / 认证失败 / 网络 / 冲突。 */
  kind?: 'identity' | 'update' | 'auth' | 'network' | 'conflict' | 'other';
}

/** 把 Git / 接口错误翻成一句日常中文，原始信息收进「详情」。 */
export function plainError(err: unknown, fallback: string): PlainError {
  // 匹配要连 detail 一起看：push 被拒绝等关键行常常在 git 输出的后几行，
  // errorText 只拼了第一行，单独用它会退化成兜底文案。
  const rawParts: string[] = [];
  if (err instanceof ApiError) {
    rawParts.push(errorText(err) || '', err.detail || '');
  } else if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    for (const key of ['message', 'detail', 'output', 'error'] as const) {
      const value = rec[key];
      if (typeof value === 'string' && value) rawParts.push(value);
    }
  } else {
    rawParts.push(errorText(err) || '');
  }
  const raw = rawParts.filter(Boolean).join(' ').trim();
  const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const code = typeof rec?.code === 'string' ? rec.code : undefined;
  const step = typeof rec?.step === 'string' ? rec.step : undefined;
  const staged = typeof rec?.staged === 'boolean' ? rec.staged : undefined;
  const reason = typeof rec?.reason === 'string' ? rec.reason : undefined;
  const skipped = typeof rec?.skipped === 'string' ? rec.skipped : undefined;
  let title = fallback;
  let kind: PlainError['kind'] = 'other';
  if (isWriteBusyError(err)) {
    title = typeof rec?.message === 'string' && rec.message
      ? rec.message
      : (err instanceof ApiError && err.message) || '项目正忙，请稍后再试。';
  } else if (code && code.startsWith('GITHUB_')) {
    title = (err instanceof ApiError && err.message) || fallback;
  } else if (code === 'IDENTITY_MISSING') {
    title = '还没有设置名字和邮箱。';
    kind = 'identity';
  } else if (code === 'UNDO_NOT_SAVE') {
    title = '只能撤销最近一次由这里完成的保存。';
  } else if (code === 'HEAD_MOVED') {
    title = '保存之后又有新的变化，不能撤销这次保存。';
  } else if (code === 'UNDO_ROOT_COMMIT') {
    title = '第一次保存不能撤销。';
  } else if (code === 'UNDO_MERGE_COMMIT') {
    title = '合并产生的保存不能撤销。';
  } else if (code === 'UNDO_PUSHED') {
    title = '这次保存已经上传到网上了，不能撤销。';
  } else if (code === 'DETACHED_HEAD') {
    title = '当前不在分支上，不能完成这个操作。';
  } else if (code === 'OPERATION_IN_PROGRESS') {
    title = '还有没完成的操作，请先处理完。';
  } else if (code === 'REPO_CONFLICTED') {
    title = '还有冲突没解决，请先处理。';
  } else if (code === 'REPO_NOT_OPEN') {
    title = '这个项目还没打开，请重新打开。';
  } else if (code === 'GIT_FAILED' && (step === 'commit' || staged === true)) {
    if (reason === 'hook') title = '保存被项目的检查拦住了，改动已经暂存，请处理后再试。';
    else if (reason === 'signing') title = '签名没有成功，改动已经暂存，请检查设置后再试。';
    else title = '改动已经暂存，但还没有保存成功，请再试一次。';
  } else if (code === 'GIT_FAILED' && step === 'stage') {
    title = '没能整理这些修改，请再试一次。';
  } else if (code === 'PUSH_REJECTED') {
    title = '网上有更新的内容，先下载再上传。';
    kind = 'update';
  } else if (code === 'PUSH_AUTH_FAILED') {
    title = '登录失败，请检查账号或权限。';
    kind = 'auth';
  } else if (code === 'PUSH_NETWORK') {
    title = '连不上网络，请检查后再试。';
    kind = 'network';
  } else if (skipped === 'NO_REMOTE') {
    title = '还没有连接到网上。';
  } else if (skipped === 'NO_BRANCH' || skipped === 'DETACHED_HEAD') {
    title = '当前不在分支上，不能上传。';
  } else if (skipped === 'BEHIND') {
    title = '网上有更新的内容，先下载再上传。';
    kind = 'update';
  } else if (skipped === 'AMBIGUOUS_REMOTE') {
    title = '有多个网上保存位置，请到专业模式里选择。';
  } else if (/rejected|non-fast-forward|fetch first|behind/i.test(raw)) {
    title = '网上有更新的内容，先下载再上传。';
    kind = 'update';
  } else if (/could not resolve host|unable to access|failed to connect|timed out|network is unreachable|connection refused|Failed to fetch/i.test(raw)) {
    title = '连不上网络，请检查后再试。';
    kind = 'network';
  } else if (/Authentication failed|could not read Username|Permission denied|403|401|access denied/i.test(raw)) {
    title = '登录失败，请检查账号或权限。';
    kind = 'auth';
  } else if (/conflict/i.test(raw)) {
    title = '两边改到了同一处，需要先解决冲突。';
    kind = 'conflict';
  } else if (/not a git repository/i.test(raw)) {
    title = '这个文件夹不是项目。';
  } else if (/nothing to commit|no changes added/i.test(raw)) {
    title = '没有新的修改需要保存。';
  } else if (/Please tell me who you are|unable to auto-detect email|empty ident/i.test(raw)) {
    title = '还没有设置名字和邮箱。';
    kind = 'identity';
  } else if (/no upstream|has no upstream|no tracking/i.test(raw)) {
    title = '还没有连接到网上。';
  } else if (/already exists/i.test(raw)) {
    title = /branch|分支/i.test(raw) ? '已经有同名的分支了，换个名字试试。' : '已经有一个同名项目或文件了。';
  } else if (/not a valid branch name|invalid branch name/i.test(raw)) {
    title = '分支名称不合用，请换一个。';
  } else if (/could not read from remote repository/i.test(raw)) {
    title = '找不到网上的项目，或还没有连接好。';
  }
  let full = raw;
  if (err instanceof ApiError && err.detail) {
    full = err.detail;
  } else if (rec && !(err instanceof Error)) {
    const parts = (['detail', 'output'] as const)
      .map((key) => rec[key])
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    if (parts.length > 0) full = parts.join('\n');
    else if (typeof rec.message === 'string') full = rec.message;
  }
  return { title, detail: isWriteBusyError(err) ? undefined : (full && full !== title ? full : undefined), kind };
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
