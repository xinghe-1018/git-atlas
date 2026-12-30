import { errorDetail, errorText } from '../api';

export type ErrorAction = 'pull' | 'settings-identity' | 'conflicts' | 'retry' | 'remotes' | 'details';

export type ErrorKind = 'non-fast-forward' | 'identity' | 'conflict' | 'lock' | 'auth' | 'hook' | 'unknown';

export interface ErrorGuide {
  kind: ErrorKind;
  title: string;
  message: string;
  actions: ErrorAction[];
  raw?: string;
}

const NON_FAST_FORWARD_RE = /non-fast-forward|non fast forward|updates were rejected|\[rejected\]|\brejected\b|更新被拒绝|fetch first/i;
const IDENTITY_RE = /author identity unknown|committer identity unknown|unable to auto-detect email|empty ident|user\.name|user\.email|please tell me who you are|no email was given|unable to detect email/i;
const CONFLICT_RE = /conflict|automatic merge failed|fix conflicts|merge conflict|冲突/i;
const LOCK_RE = /index\.lock|unable to create '.*\.lock'|another git process seems to be running|lock file already exists/i;
const AUTH_RE = /authentication failed|permission denied|publickey|could not read username|could not read password|invalid username or password|support for password authentication was removed|host key verification failed|认证|令牌/i;
const HOOK_RE = /pre-commit|commit-msg|pre-push|prepare-commit-msg|post-commit|pre-rebase|post-merge|hook|钩子/i;

function errorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

function collectText(err: unknown): string {
  const parts: string[] = [];
  const primary = errorText(err);
  if (primary) parts.push(primary);
  const detail = errorDetail(err);
  if (detail) parts.push(detail);
  const code = errorCode(err);
  if (code) parts.push(code);
  if (err && typeof err === 'object') {
    const command = (err as { command?: unknown }).command;
    if (typeof command === 'string' && command) parts.push(command);
  }
  if (err instanceof Error && err.message) parts.push(err.message);
  return parts.join('\n');
}

function rawOf(err: unknown): string | undefined {
  const detail = errorDetail(err);
  if (detail) return detail;
  if (err instanceof Error && err.message) return err.message;
  if (err === null || err === undefined) return undefined;
  return String(err);
}

/** 把底层 git / API 错误翻译成用户能直接执行的下一步。 */
export function classifyError(err: unknown): ErrorGuide {
  const text = collectText(err);
  const code = errorCode(err);
  const raw = rawOf(err);

  // 1) 推送被拒绝 / non-fast-forward：先下载远端最新内容。
  if (NON_FAST_FORWARD_RE.test(text)) {
    return {
      kind: 'non-fast-forward',
      title: '网上有更新的内容',
      message: '远端有新的提交，先下载最新内容再继续。',
      actions: ['pull'],
      raw,
    };
  }

  // 2) 身份缺失：引导设置姓名邮箱。
  if (IDENTITY_RE.test(text)) {
    return {
      kind: 'identity',
      title: '还没有设置提交身份',
      message: '提交需要姓名和邮箱，设置后即可继续。',
      actions: ['settings-identity'],
      raw,
    };
  }

  // 3) 冲突：跳到冲突解决页。
  if (/conflict/i.test(code) || CONFLICT_RE.test(text)) {
    return {
      kind: 'conflict',
      title: '有冲突需要解决',
      message: '解决冲突文件并标记已解决后即可继续操作。',
      actions: ['conflicts'],
      raw,
    };
  }

  // 4) index.lock：另一个 Git 进程占着仓库，稍后重试。
  if (LOCK_RE.test(text)) {
    return {
      kind: 'lock',
      title: '仓库被另一个 Git 操作占用',
      message: '稍等片刻后重试；若持续失败，请检查是否有其他 Git 工具正在运行。',
      actions: ['retry'],
      raw,
    };
  }

  // 5) 认证失败：检查远端设置。
  if (AUTH_RE.test(text)) {
    return {
      kind: 'auth',
      title: '身份验证失败',
      message: '请检查远端地址、账号和访问令牌（或 SSH 公钥）配置。',
      actions: ['remotes'],
      raw,
    };
  }

  // 6) 钩子拦截：重试并给原始输出。
  if (HOOK_RE.test(text)) {
    return {
      kind: 'hook',
      title: '操作被钩子拦截',
      message: '仓库钩子拒绝了本次操作，请查看原始输出后修正并重试。',
      actions: ['retry', 'details'],
      raw,
    };
  }

  // 7) 默认：直接展示错误文案，若有 onRetry 则由组件提供重试按钮。
  return {
    kind: 'unknown',
    title: errorText(err) || '操作失败',
    message: '',
    actions: ['retry'],
    raw,
  };
}
