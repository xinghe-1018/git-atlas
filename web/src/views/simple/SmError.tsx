import { useState } from 'react';
import { AlertTriangle, CloudDownload, Settings, X } from 'lucide-react';
import { api } from '../../api';
import { openSettings } from '../../lib/settings';
import { plainError, type PlainError } from './shared';

export interface SmErrorProps {
  error: PlainError;
  onDismiss?: () => void;
  /** 用于「下载最新内容」按钮；有仓库才能拉取。 */
  repo?: string;
  /** 下一步操作完成（如下载成功）后刷新项目。 */
  onDone?: () => void;
  /** 认证失败时进入专业模式的远端设置。 */
  onOpenRemotes?: () => void;
}

/** 紧凑错误条：保留 plainError 文案 + 可执行下一步 + 可展开原始输出。 */
export function SmError({ error, onDismiss, repo, onDone, onOpenRemotes }: SmErrorProps) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isIdentity = error.kind === 'identity' || /名字和邮箱/.test(error.title);
  const isUpdate = error.kind === 'update' || /网上有更新的内容/.test(error.title);
  const isAuth = error.kind === 'auth' || /登录失败/.test(error.title);

  async function download() {
    if (busy || !repo) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.pull(repo, { mode: 'merge', autostash: true });
      if (res.ok === false) {
        setActionError(plainError(res, '没能下载最新内容，请再试一次。').title);
      } else {
        onDismiss?.();
      }
      onDone?.();
    } catch (err) {
      setActionError(plainError(err, '没能下载最新内容，请再试一次。').title);
      onDone?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sm-error" role="alert">
      <AlertTriangle size={14} className="sm-error__icon" />
      <div className="sm-error__body">
        <span className="sm-error__title">{error.title}</span>
        {(isIdentity || (isUpdate && repo) || (isAuth && onOpenRemotes)) && (
          <div className="sm-error__actions">
            {isIdentity && (
              <button type="button" className="sm-btn sm-btn--primary sm-btn--sm" onClick={() => openSettings('identity')}>
                <Settings size={12} aria-hidden="true" /> 设置姓名邮箱
              </button>
            )}
            {isUpdate && repo && (
              <button type="button" className="sm-btn sm-btn--primary sm-btn--sm" onClick={() => void download()} disabled={busy}>
                <CloudDownload size={12} aria-hidden="true" /> {busy ? '下载中…' : '下载最新内容'}
              </button>
            )}
            {isAuth && onOpenRemotes && (
              <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" onClick={onOpenRemotes}>
                打开远端设置
              </button>
            )}
          </div>
        )}
        {actionError && <span className="sm-error__action-error">{actionError}</span>}
        {error.detail && (
          <details className="sm-details">
            <summary>原始输出</summary>
            <pre>{error.detail}</pre>
          </details>
        )}
      </div>
      {onDismiss && (
        <button type="button" className="sm-error__close" aria-label="关闭错误提示" onClick={onDismiss}>
          <X size={13} />
        </button>
      )}
    </div>
  );
}
