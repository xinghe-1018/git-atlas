import { AlertTriangle } from 'lucide-react';
import type { PlainError } from './shared';

export function SmError({ error }: { error: PlainError }) {
  return (
    <div className="sm-error" role="alert">
      <AlertTriangle size={24} />
      <div>
        <div className="sm-error__title">{error.title}</div>
        {error.detail && (
          <details className="sm-details">
            <summary>技术细节</summary>
            <pre>{error.detail}</pre>
          </details>
        )}
      </div>
    </div>
  );
}
