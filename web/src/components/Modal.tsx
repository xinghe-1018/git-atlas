import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { prefersReducedMotion } from '../lib/motion';

/**
 * Modal with an enter animation (CSS, driven by tokens) and a WAAPI exit ghost.
 * On unmount we clone the overlay into <body>, strip live ids/inputs and fade it out,
 * so closing by Escape, the X button, the overlay or a successful submit all share one exit.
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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
      ghost.style.backgroundColor = 'rgba(3, 7, 16, 0.66)';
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
      onMouseDown={(e) => { if (closeOnOverlay && e.target === e.currentTarget) onClose(); }}
    >
      <div className={'modal' + (size ? ' modal--' + size : '')} role="dialog" aria-modal="true">
        <div className="modal__head">
          <div className="modal__title">{icon}{title}</div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </div>
        <div className="modal__body">{children}</div>
        {footer && <div className="modal__foot">{footer}</div>}
      </div>
    </div>
  );
}
