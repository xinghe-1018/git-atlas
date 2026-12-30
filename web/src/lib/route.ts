import type { ViewKey } from '../view-types';

export type AppMode = 'simple' | 'pro';

export interface AppRoute {
  mode: AppMode;
  repo: string | null;
  view: ViewKey | null;
  ref: string | null;
  path: string | null;
}

export const VIEW_KEYS: readonly ViewKey[] = [
  'working', 'history', 'insights', 'project-compare', 'branches', 'remotes',
  'tags', 'stash', 'conflicts', 'tools', 'journal',
];

/**
 * Parse a location hash into an app route. Only `#/simple…` and `#/pro…` are routes;
 * plain anchors such as `#main-content` return null so they never overwrite app state.
 * `URLSearchParams` handles percent-encoding, so Windows paths and unicode refs survive.
 */
export function parseHash(hash: string): AppRoute | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw.startsWith('/')) return null;
  const qIndex = raw.indexOf('?');
  const pathPart = (qIndex === -1 ? raw.slice(1) : raw.slice(1, qIndex)).replace(/\/+$/, '');
  if (pathPart !== 'simple' && pathPart !== 'pro') return null;
  const params = new URLSearchParams(qIndex === -1 ? '' : raw.slice(qIndex + 1));
  const repo = params.get('repo')?.trim() || null;
  const viewRaw = params.get('view');
  const view = viewRaw && (VIEW_KEYS as readonly string[]).includes(viewRaw) ? (viewRaw as ViewKey) : null;
  const ref = params.get('ref')?.trim() || null;
  const path = params.get('path')?.trim() || null;
  return { mode: pathPart, repo, view, ref, path };
}

/** Serialize a route into a canonical hash, e.g. `#/pro?repo=D%3A%2FProjects%2Fx&view=history&path=src%2Fa.ts`. */
export function formatHash(route: AppRoute): string {
  const params = new URLSearchParams();
  if (route.repo) params.set('repo', route.repo);
  if (route.view) params.set('view', route.view);
  if (route.ref) params.set('ref', route.ref);
  if (route.path) params.set('path', route.path);
  const q = params.toString();
  return '#/' + route.mode + (q ? '?' + q : '');
}

/** Parse the current window hash; safe to call in non-browser contexts (returns null). */
export function readLocationRoute(): AppRoute | null {
  try {
    if (typeof window === 'undefined') return null;
    return parseHash(window.location.hash);
  } catch {
    return null;
  }
}
