import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

const CLOSE_MS = 160;
const GAP = 6;
const VIEWPORT_PAD = 8;

/**
 * Floating action menu. Rendered in a portal with fixed positioning so it can never be clipped
 * by an ancestor with overflow:hidden (cards, scroll containers). It flips above the trigger when
 * there is not enough room below, shifts to stay inside the viewport, and closes on outside
 * press, Escape, scroll or resize.
 */
export function Menu({ trigger, items, align = 'right', label }: {
  trigger: ReactNode;
  items: (MenuItem | 'sep' | { label: string; heading: true })[];
  align?: 'left' | 'right';
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [shown, setShown] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);

  // Mount immediately on open; on close keep the node for the exit transition, then unmount.
  useEffect(() => {
    if (open) {
      if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null; }
      setMounted(true);
      return;
    }
    setShown(false);
    closeTimer.current = window.setTimeout(() => {
      setMounted(false);
      setPos(null);
      closeTimer.current = null;
    }, CLOSE_MS + 30);
    return () => {
      if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null; }
    };
  }, [open]);

  // Flip to the open state after mount so the transition has a starting frame to animate from.
  useEffect(() => {
    if (!open || !mounted) { setShown(false); return; }
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => setShown(true)); });
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
  }, [open, mounted]);

  // Measure the trigger + menu once the portal node exists, before first paint.
  const place = useCallback(() => {
    const wrap = wrapRef.current;
    const menu = menuRef.current;
    if (!wrap || !menu) return;
    const r = wrap.getBoundingClientRect();
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 200;
    const below = window.innerHeight - r.bottom - GAP;
    const above = r.top - GAP;
    const up = below < mh && above > below;
    let left = align === 'left' ? r.left : r.right - mw;
    left = Math.max(VIEWPORT_PAD, Math.min(left, window.innerWidth - mw - VIEWPORT_PAD));
    const top = up ? Math.max(VIEWPORT_PAD, r.top - mh - GAP) : Math.min(r.bottom + GAP, window.innerHeight - mh - VIEWPORT_PAD);
    setPos({ top, left, up });
  }, [align]);

  useLayoutEffect(() => {
    if (!open || !mounted) return;
    place();
  }, [open, mounted, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onScroll = (e: Event) => {
      const t = e.target;
      if (t instanceof Node && menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  return (
    <div className="menu-wrap" ref={wrapRef}>
      <button type="button" className="btn btn--sm" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open} aria-label={label}>
        {trigger}
      </button>
      {mounted && createPortal(
        <div
          ref={menuRef}
          className={'menu' + (align === 'left' ? ' menu--left' : '') + (pos?.up ? ' menu--up' : '') + (shown ? ' is-open' : '')}
          role="menu"
          aria-hidden={!open}
          inert={!open}
          style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
        >
          {items.map((it, i) => {
            if (it === 'sep') return <div key={i} className="menu__sep" />;
            if ('heading' in it) return <div key={i} className="menu__label">{it.label}</div>;
            return (
              <button
                key={i}
                type="button"
                role="menuitem"
                className={'menu__item' + (it.danger ? ' menu__item--danger' : '')}
                disabled={it.disabled}
                onClick={() => { setOpen(false); it.onClick(); }}
              >
                {it.icon}{it.label}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
