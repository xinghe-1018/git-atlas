import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, ArrowLeft } from 'lucide-react';

interface Props {
  children: ReactNode;
  /** Change this key (e.g. repo or view id) to clear a caught error when navigating away. */
  resetKey?: string;
  onBack?: () => void;
  title?: string;
}

interface State {
  error: Error | null;
  resetKey?: string;
}

/**
 * Panel-level error boundary: a render crash in a view or simple main panel is contained
 * here instead of blanking the shell. Drafts live in localStorage, so reload/back keeps them.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.resetKey !== state.resetKey) return { error: null, resetKey: props.resetKey };
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the report in console for debugging; the UI fallback stays human-readable.
    console.error('[GitAtlas] view crashed', error, info.componentStack);
  }

  private goBack = (): void => {
    if (this.props.onBack) { this.props.onBack(); return; }
    try { window.history.back(); } catch { window.location.reload(); }
  };

  private reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message || String(this.state.error);
    return (
      <div className="error-boundary panel-enter" role="alert" aria-live="assertive">
        <div className="error-boundary__icon" aria-hidden="true"><AlertTriangle size={22} /></div>
        <div className="error-boundary__title">{this.props.title || '这个面板出了点问题'}</div>
        <div className="error-boundary__desc">其他面板仍可使用。你的草稿保存在本地，重新加载或返回后不会丢失。</div>
        <div className="error-boundary__detail mono">{message}</div>
        <div className="error-boundary__actions">
          <button type="button" className="btn btn--primary" onClick={this.reload}><RefreshCw size={13} /> 重新加载页面</button>
          <button type="button" className="btn" onClick={this.goBack}><ArrowLeft size={13} /> 返回</button>
        </div>
      </div>
    );
  }
}
