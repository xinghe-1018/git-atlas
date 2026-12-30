import { AlertTriangle, X } from 'lucide-react';
import type { PlainError } from './shared';

export function SmError({ error, onDismiss }: { error: PlainError; onDismiss?: () => void }) {
  return (
    <div className="sm-error" role="alert">
      <AlertTriangle size={14} className="sm-error__icon" />
      <div className="sm-error__body">
        <span className="sm-error__title">{error.title}</span>
        {error.detail && (
          <details className="sm-details">
            <summary>详情</summary>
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
