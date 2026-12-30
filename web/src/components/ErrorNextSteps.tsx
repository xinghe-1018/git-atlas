import { useState } from 'react';
import {
  AlertTriangle, ArrowDownToLine, Cloud, GitMerge, Loader as LoaderIcon, RefreshCw, UserRound,
} from 'lucide-react';
import { api, errorDetail, errorText } from '../api';
import { classifyError } from '../lib/errorGuide';
import { openSettings } from '../lib/settings';
import type { ViewKey } from '../view-types';

export interface ErrorNextStepsProps {
  error: unknown;
  repo?: string | null;
  onRetry?: () => void;
  onDone?: () => void;
  onNavigate?: (v: ViewKey) => void;
  compact?: boolean;
}

/** 紧凑的“错误 + 下一步”警示条：识别常见 git 失败并给出可执行按钮。 */
export function ErrorNextSteps({
  error, repo, onRetry, onDone, onNavigate, compact = false,
}: ErrorNextStepsProps) {
  const guide = classifyError(error);
  const [busy, setBusy] = useState(false);
  const [pullError, setPullError] = useState<unknown>(null);

  const detail = errorDetail(error);
  const showDetails = Boolean(detail && detail !== guide.title);

  const has = (a: string) => guide.actions.includes(a as never);
  const pull = has('pull');
  const identity = has('settings-identity');
  const conflicts = has('conflicts');
  const retry = has('retry') && Boolean(onRetry);
  const remotes = has('remotes');

  const doPull = async () => {
    if (busy) return;
    if (!repo) { setPullError(new Error('没有打开仓库，无法下载。')); return; }
    setBusy(true);
    setPullError(null);
    try {
      await api.pull(repo, { mode: 'merge', autostash: true });
      onDone?.();
    } catch (e) {
      setPullError(e);
    } finally {
      setBusy(false);
    }
  };

  const pullDetail = pullError ? errorDetail(pullError) : undefined;
  const showPullDetail = Boolean(pullDetail && pullDetail !== errorText(pullError));

  return (
    <div
      className={'errnext errnext--' + guide.kind + (compact ? ' errnext--compact' : '')}
      role="alert"
    >
      <div className="errnext__row">
        <AlertTriangle size={compact ? 14 : 16} className="errnext__icon" aria-hidden="true" />
        <div className="errnext__body">
          <div className="errnext__title">{guide.title}</div>
          {guide.message && guide.message !== guide.title && (
            <div className="errnext__msg">{guide.message}</div>
          )}
        </div>
        <div className="errnext__actions">
          {pull && (
            <button
              type="button"
              className="btn btn--sm btn--primary errnext__btn"
              onClick={() => void doPull()}
              disabled={busy || !repo}
              title={repo ? '下载远端最新内容' : '请先打开仓库'}
            >
              {busy ? <LoaderIcon size={13} className="spin" aria-hidden="true" /> : <ArrowDownToLine size={13} aria-hidden="true" />}
              {busy ? '正在下载…' : '下载最新内容'}
            </button>
          )}
          {identity && (
            <button
              type="button"
              className="btn btn--sm btn--primary errnext__btn"
              onClick={() => openSettings('identity')}
            >
              <UserRound size={13} aria-hidden="true" /> 设置姓名邮箱
            </button>
          )}
          {conflicts && (
            <button
              type="button"
              className="btn btn--sm btn--primary errnext__btn"
              onClick={() => onNavigate?.('conflicts')}
              disabled={!onNavigate}
            >
              <GitMerge size={13} aria-hidden="true" /> 去解决冲突
            </button>
          )}
          {retry && (
            <button
              type="button"
              className="btn btn--sm errnext__btn"
              onClick={() => onRetry?.()}
            >
              <RefreshCw size={13} aria-hidden="true" /> 重试
            </button>
          )}
          {remotes && (
            <button
              type="button"
              className="btn btn--sm btn--primary errnext__btn"
              onClick={() => onNavigate?.('remotes')}
              disabled={!onNavigate}
            >
              <Cloud size={13} aria-hidden="true" /> 打开远端设置
            </button>
          )}
        </div>
      </div>

      {Boolean(pullError) && (
        <div className="errnext__fail" role="alert">
          <div>{errorText(pullError)}</div>
          {showPullDetail && <pre className="errnext__pre mono">{pullDetail}</pre>}
        </div>
      )}

      {showDetails && (
        <details className="errnext__details">
          <summary>原始输出</summary>
          <pre className="errnext__pre mono">{detail}</pre>
        </details>
      )}
    </div>
  );
}
