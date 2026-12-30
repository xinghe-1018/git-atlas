import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from './Modal';

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;
const Ctx = createContext<ConfirmFn | null>(null);

export function useConfirm(): ConfirmFn {
  const c = useContext(Ctx);
  if (!c) throw new Error('useConfirm must be used inside ConfirmProvider');
  return c;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    return new Promise<boolean>((resolve) => setState({ ...opts, resolve }));
  }, []);

  const close = (value: boolean) => {
    if (state) state.resolve(value);
    setState(null);
  };

  return (
    <Ctx.Provider value={confirm}>
      {children}
      {state && (
        <Modal
          title={state.title}
          icon={<AlertTriangle size={16} color={state.danger ? 'var(--red)' : 'var(--amber)'} />}
          onClose={() => close(false)}
          footer={(
            <>
              {/* 危险操作默认把焦点放在「取消」上，避免误按 Enter 直接丢数据。 */}
              <button className="btn" onClick={() => close(false)} autoFocus={!!state.danger}>{state.cancelLabel || '取消'}</button>
              <button
                className={'btn ' + (state.danger ? 'btn--danger-solid' : 'btn--primary')}
                onClick={() => close(true)}
                autoFocus={!state.danger}
              >
                {state.confirmLabel || '确认'}
              </button>
            </>
          )}
        >
          <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.65 }}>
            {typeof state.message === 'string' ? <span style={{ whiteSpace: 'pre-wrap' }}>{state.message}</span> : state.message}
          </div>
        </Modal>
      )}
    </Ctx.Provider>
  );
}
