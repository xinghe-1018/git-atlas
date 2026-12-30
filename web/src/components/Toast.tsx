import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

type ToastKind = 'success' | 'error' | 'info';
type ToastPhase = 'enter' | 'open' | 'leave';
interface ToastItem { id: number; kind: ToastKind; message: string; detail?: string; phase: ToastPhase }
interface ToastApi {
  push: (kind: ToastKind, message: string, detail?: string) => void;
  success: (message: string, detail?: string) => void;
  error: (message: string, detail?: string) => void;
  info: (message: string, detail?: string) => void;
}

const Ctx = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const c = useContext(Ctx);
  if (!c) throw new Error('useToast must be used inside ToastProvider');
  return c;
}

const ICONS: Record<ToastKind, typeof Info> = { success: CheckCircle2, error: AlertCircle, info: Info };
const LEAVE_MS = 260;
const OPEN_MS = 20;
const durationOf = (kind: ToastKind) => (kind === 'error' ? 8000 : 4200);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Map<number, number>());
  const leaveTimers = useRef(new Map<number, number>());

  const clearTimer = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t !== undefined) { window.clearTimeout(t); timers.current.delete(id); }
  }, []);

  const remove = useCallback((id: number) => {
    clearTimer(id);
    const lt = leaveTimers.current.get(id);
    if (lt !== undefined) { window.clearTimeout(lt); leaveTimers.current.delete(id); }
    setItems((xs) => xs.filter((x) => x.id !== id));
  }, [clearTimer]);

  const dismiss = useCallback((id: number) => {
    clearTimer(id);
    setItems((xs) => xs.map((x) => (x.id === id && x.phase !== 'leave' ? { ...x, phase: 'leave' } : x)));
    if (leaveTimers.current.has(id)) return;
    const lt = window.setTimeout(() => { leaveTimers.current.delete(id); remove(id); }, LEAVE_MS);
    leaveTimers.current.set(id, lt);
  }, [clearTimer, remove]);

  const schedule = useCallback((id: number, ms: number) => {
    clearTimer(id);
    if (ms <= 0) { dismiss(id); return; }
    const t = window.setTimeout(() => { timers.current.delete(id); dismiss(id); }, ms);
    timers.current.set(id, t);
  }, [clearTimer, dismiss]);

  const push = useCallback((kind: ToastKind, message: string, detail?: string) => {
    const id = ++seq.current;
    setItems((xs) => {
      const dropped = xs.slice(0, Math.max(0, xs.length - 3));
      dropped.forEach((d) => clearTimer(d.id));
      return [...xs.slice(-3), { id, kind, message, detail, phase: 'enter' as ToastPhase }];
    });
    window.setTimeout(() => {
      setItems((xs) => xs.map((x) => (x.id === id && x.phase === 'enter' ? { ...x, phase: 'open' } : x)));
    }, OPEN_MS);
    schedule(id, durationOf(kind));
  }, [clearTimer, schedule]);

  useEffect(() => {
    const auto = timers.current;
    const leave = leaveTimers.current;
    return () => {
      auto.forEach((t) => window.clearTimeout(t)); auto.clear();
      leave.forEach((t) => window.clearTimeout(t)); leave.clear();
    };
  }, []);

  // 稳定引用：toast 状态变化时不能让所有使用 useToast 的视图重跑依赖它的 effect（否则一次提示会引发整页重新请求）。
  const api = useMemo<ToastApi>(() => ({
    push,
    success: (m, d) => push('success', m, d),
    error: (m, d) => push('error', m, d),
    info: (m, d) => push('info', m, d),
  }), [push]);

  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toasts" aria-live="polite">
        {items.map((t) => {
          const Icon = ICONS[t.kind];
          const shown = t.phase !== 'enter';
          return (
            <div
              key={t.id}
              className={'toast-slot' + (shown ? ' is-in' : '')}
              onMouseEnter={() => clearTimer(t.id)}
              onMouseLeave={() => { if (t.phase === 'open') schedule(t.id, durationOf(t.kind)); }}
            >
              <div className="toast-slot__clip">
                <div className={'toast toast--' + t.kind} role={t.kind === 'error' ? 'alert' : 'status'}>
                  <span className="toast__icon-wrap" aria-hidden="true"><Icon size={16} className="toast__icon" /></span>
                  <div className="toast__body">
                    <div className="toast__msg">{t.message}</div>
                    {t.detail && <div className="toast__detail">{t.detail}</div>}
                  </div>
                  <button className="icon-btn icon-btn--sm" onClick={() => dismiss(t.id)} aria-label="关闭通知"><X size={13} /></button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Ctx.Provider>
  );
}
