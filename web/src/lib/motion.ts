import { flushSync } from 'react-dom';

/** True when the OS asks for reduced motion. All JS-driven motion must bail out on this. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface ViewTransitionLike {
  finished: Promise<void>;
  ready: Promise<void>;
  updateCallbackDone: Promise<void>;
  skipTransition: () => void;
}

type TransitionDocument = Document & {
  startViewTransition?: (callback: () => void | Promise<void>) => ViewTransitionLike;
};

export type TransitionKind = 'view';

// Persistent capability flag: when real view transitions are available, CSS suppresses its
// mount-animation fallbacks so snapshots are captured in their final state (no double motion).
if (typeof document !== 'undefined' && typeof (document as TransitionDocument).startViewTransition === 'function' && !prefersReducedMotion()) {
  document.documentElement.dataset.vtOk = '1';
}

/**
 * Run a React state update as a View Transition (cross-fade / directional slide between snapshots).
 * Falls back to an instant update when the API or the user's motion preference says no.
 * The `data-vt` attribute on <html> lets CSS scope old/new pseudo-element animations to the kind of
 * transition that is running, and suppresses competing mount animations while a snapshot is captured.
 */
export function withViewTransition(kind: TransitionKind, update: () => void): void {
  const doc = document as TransitionDocument;
  const root = document.documentElement;
  if (typeof doc.startViewTransition !== 'function' || prefersReducedMotion() || root.dataset.vt) {
    update();
    return;
  }
  root.dataset.vt = kind;
  let transition: ViewTransitionLike;
  try {
    transition = doc.startViewTransition(() => {
      flushSync(update);
    });
  } catch {
    delete root.dataset.vt;
    update();
    return;
  }
  const cleanup = () => {
    if (root.dataset.vt === kind) delete root.dataset.vt;
  };
  transition.finished.then(cleanup, cleanup);
  transition.updateCallbackDone.then(undefined, cleanup);
}

/** Retrigger a one-shot CSS class (e.g. refresh icon spin) without keeping state around. */
export function nextFrame(fn: () => void): () => void {
  const a = requestAnimationFrame(() => {
    const b = requestAnimationFrame(fn);
    handles.b = b;
  });
  const handles: { a?: number; b?: number } = { a };
  return () => {
    if (handles.a) cancelAnimationFrame(handles.a);
    if (handles.b) cancelAnimationFrame(handles.b);
  };
}
