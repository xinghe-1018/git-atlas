import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import type { RefLabel } from '@shared/types';
import { copyText } from '../lib/format';
import { useToast } from './Toast';

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} />;
}

export function EmptyState(props: { icon?: ReactNode; title: string; desc?: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      {props.icon && <div className="empty__icon">{props.icon}</div>}
      <div className="empty__title">{props.title}</div>
      {props.desc && <div className="empty__desc">{props.desc}</div>}
      {props.children && <div className="empty__actions">{props.children}</div>}
    </div>
  );
}

/**
 * Accordion / disclosure that animates height both ways (grid-template-rows 0fr <-> 1fr).
 * Children stay mounted after the first open so the collapse can animate out; `inert` keeps
 * closed content out of the tab order and accessibility tree.
 */
export function Collapse({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => { if (open) setMounted(true); }, [open]);
  return (
    <div className={'collapse' + (open ? ' is-open' : '') + (className ? ' ' + className : '')} inert={!open}>
      <div className="collapse__inner">{mounted ? children : null}</div>
    </div>
  );
}

export function RefPill({ r }: { r: RefLabel }) {
  let cls = 'ref-pill--other';
  if (r.type === 'head') cls = 'ref-pill--head';
  else if (r.type === 'branch') cls = r.isHead ? 'ref-pill--head' : 'ref-pill--branch';
  else if (r.type === 'remote') cls = 'ref-pill--remote';
  else if (r.type === 'tag') cls = 'ref-pill--tag';
  const label = r.type === 'head' ? 'HEAD' : r.type === 'tag' ? r.name : r.name;
  return <span className={'ref-pill ' + cls} title={r.type + ': ' + r.name}>{label}</span>;
}

export function CopyButton({ text, label, size = 13, className = 'icon-btn icon-btn--sm' }: { text: string; label?: string; size?: number; className?: string }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1300);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className={className}
      title={label || '复制'}
      aria-label={label || '复制'}
      onClick={async (e) => {
        e.stopPropagation();
        await copyText(text);
        setDone(true);
        toast.success('已复制' + (label ? '：' + label : ''));
      }}
    >
      <span className="icon-swap" key={done ? 'done' : 'copy'} aria-hidden="true">
        {done ? <Check size={size} color="var(--accent-text)" /> : <Copy size={size} />}
      </span>
    </button>
  );
}

export function StatAddDel({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="file-item__stat">
      <span className="stat-add">+{additions}</span>
      <span className="stat-del">-{deletions}</span>
    </span>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="section-label">{children}</div>;
}
