import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { prefersReducedMotion } from '../lib/motion';

// 打开中的弹窗栈：只有最顶层的弹窗响应 Escape，避免嵌套弹窗（如确认框里的选择器）一次全关。
const modalStack: number[] = [];
let modalSeq = 0;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('inert') || el.closest('[inert]')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    // offsetParent 为 null 通常表示 display:none 或脱离布局的隐藏控件。
    return el.getClientRects().length > 0;
  });
}

/**
 * Modal with an enter animation (CSS, driven by tokens) and a WAAPI exit ghost.
 * On unmount we clone the overlay into <body>, strip live ids/inputs and fade it out,
 * so closing by Escape, the X button, the overlay or a successful submit all share one exit.
 *
 * 可访问性：role=dialog + aria-modal + aria-labelledby；打开时保存并移入焦点，Tab / Shift+Tab 在
 * 弹窗内循环，关闭后焦点回到打开它的元素；Escape 只关闭栈顶弹窗；遮罩仅在按下与抬起都发生在
 * 遮罩本身时才关闭（从弹窗内拖选文字到外面松手不会误关）。
 */
export function Modal(props: {
  title: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'wide' | 'xl';
  closeOnOverlay?: boolean;
}) {
  const { title, icon, onClose, children, footer, size, closeOnOverlay = true } = props;
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const downOnOverlay = useRef(false);
  const idRef = useRef(0);
  if (idRef.current === 0) idRef.current = ++modalSeq;
  const titleId = useId();

  // 焦点管理：进入时若没有 autofocus 元素获得焦点，则聚焦对话框本身；卸载时恢复到触发元素。
  useEffect(() => {
    const dialog = dialogRef.current;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
    return () => {
      if (prev && prev.isConnected) {
        // 等 React 把弹窗节点移除、焦点从弹窗内释放之后再恢复，避免被浏览器重置回 body。
        window.setTimeout(() => {
          if (prev.isConnected && (document.activeElement === document.body || document.activeElement === null)) {
            prev.focus({ preventScroll: true });
          }
        }, 0);
      }
    };
  }, []);

  // Escape 只关栈顶；Tab 在弹窗内循环。
  useEffect(() => {
    const id = idRef.current;
    modalStack.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== id) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const list = focusableIn(dialog);
      if (list.length === 0) {
        e.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      const idx = active instanceof HTMLElement ? list.indexOf(active) : -1;
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          list[list.length - 1].focus();
        }
      } else if (idx === -1 || idx === list.length - 1) {
        e.preventDefault();
        list[0].focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const i = modalStack.indexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, []);

  // Exit ghost: runs on unmount, after React has detached the overlay (we kept the node in the ref closure).
  useEffect(() => {
    const el = overlayRef.current;
    return () => {
      if (!el || prefersReducedMotion()) return;
      const ghost = el.cloneNode(true) as HTMLDivElement;
      ghost.removeAttribute('id');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.pointerEvents = 'none';
      ghost.style.animation = 'none';
      ghost.style.opacity = '1';
      ghost.style.backgroundColor = 'rgba(10, 7, 5, 0.66)';
      // Copy live control state into the clone (cloneNode only keeps attributes).
      const srcControls = el.querySelectorAll('input, textarea, select');
      const dstControls = ghost.querySelectorAll('input, textarea, select');
      srcControls.forEach((src, i) => {
        const dst = dstControls[i];
        if (src instanceof HTMLInputElement && dst instanceof HTMLInputElement) {
          dst.checked = src.checked;
          if (src.type !== 'checkbox' && src.type !== 'radio') dst.value = src.value;
        } else if (src instanceof HTMLTextAreaElement && dst instanceof HTMLTextAreaElement && 'value' in dst) {
          dst.value = src.value;
        } else if (src instanceof HTMLSelectElement && dst instanceof HTMLSelectElement && 'value' in dst) {
          dst.value = src.value;
        }
      });
      const dialog = ghost.querySelector('.modal') as HTMLElement | null;
      if (dialog) {
        dialog.style.animation = 'none';
        dialog.style.opacity = '1';
        dialog.style.transform = 'none';
      }
      document.body.appendChild(ghost);
      const ease = 'cubic-bezier(0.4, 0, 1, 1)';
      const overlayAnim = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 170, easing: ease, fill: 'forwards' });
      const dialogAnim = dialog
        ? dialog.animate(
            [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(8px) scale(0.985)' }],
            { duration: 160, easing: ease, fill: 'forwards' },
          )
        : null;
      let removed = false;
      const cleanup = () => { if (removed) return; removed = true; ghost.remove(); };
      Promise.all([overlayAnim.finished, dialogAnim ? dialogAnim.finished : Promise.resolve()]).then(cleanup, cleanup);
      window.setTimeout(cleanup, 450);
    };
  }, []);

  return (
    <div
      ref={overlayRef}
      className="modal-overlay"
      onMouseDown={(e) => { downOnOverlay.current = e.target === e.currentTarget; }}
      onClick={(e) => {
        if (downOnOverlay.current && closeOnOverlay && e.target === e.currentTarget) onCloseRef.current();
        downOnOverlay.current = false;
      }}
    >
      <div
        ref={dialogRef}
        className={'modal' + (size ? ' modal--' + size : '')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={typeof title === 'string' ? titleId : undefined}
        tabIndex={-1}
      >
        <div className="modal__head">
          <div className="modal__title" id={titleId}>{icon}{title}</div>
          <button type="button" className="icon-btn" onClick={() => onCloseRef.current()} aria-label="关闭"><X size={16} /></button>
        </div>
        <div className="modal__body">{children}</div>
        {footer && <div className="modal__foot">{footer}</div>}
      </div>
    </div>
  );
}
