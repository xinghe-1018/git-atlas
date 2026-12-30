import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

export interface VirtualListProps<T> {
  items: readonly T[];
  /** Fixed height of each row in CSS pixels. */
  rowHeight: number;
  /** Extra rows rendered above and below the viewport. Default 4. */
  overscan?: number;
  /** Render one row. `index` is the absolute index in `items`. */
  renderItem: (item: T, index: number) => ReactNode;
  /** Extra rows of content above the scroller (e.g. pagination footer) stay outside this component. */
  className?: string;
  ariaLabel?: string;
  /** Accessible role for the scroll container (defaults to list). */
  role?: string;
  getKey?: (item: T, index: number) => string | number;
  style?: CSSProperties;
}

const DEFAULT_OVERSCAN = 4;

/**
 * Lightweight fixed-row-height windowing list. The container owns the scroll offset,
 * listens to its own size (ResizeObserver + window resize fallback), and renders only
 * the visible slice plus overscan. Rows are absolutely positioned so the scroll height
 * is always `items.length * rowHeight`.
 */
export function VirtualList<T>({
  items, rowHeight, overscan = DEFAULT_OVERSCAN, renderItem, className, ariaLabel, role = 'list', getKey, style,
}: VirtualListProps<T>) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const frameRef = useRef<number | null>(null);
  const pendingTopRef = useRef(0);

  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight);
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, items.length]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  useEffect(() => () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pendingTopRef.current = el.scrollTop;
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      setScrollTop(pendingTopRef.current);
    });
  }, []);

  const total = items.length;
  const height = viewportHeight || rowHeight * 10;
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const visibleCount = Math.ceil(height / rowHeight) + overscan * 2;
  const last = Math.min(total, first + Math.max(1, visibleCount));
  const slice: ReactNode[] = [];
  for (let i = first; i < last; i++) {
    const item = items[i];
    const key = getKey ? getKey(item, i) : i;
    slice.push(
      <div
        key={key}
        role="listitem"
        style={{ position: 'absolute', top: i * rowHeight, left: 0, right: 0, height: rowHeight }}
      >
        {renderItem(item, i)}
      </div>,
    );
  }

  return (
    <div
      ref={scrollRef}
      className={className}
      role={role}
      aria-label={ariaLabel}
      onScroll={onScroll}
      style={{ overflow: 'auto', position: 'relative', ...style }}
    >
      <div style={{ position: 'relative', height: total * rowHeight, minWidth: '100%' }}>
        {slice}
      </div>
    </div>
  );
}
