import type { RebasePlanCommit, RebaseStep } from '@shared/types';

const COMMIT_PREFIX = 'gitatlas.draft.commit:';
const CONFLICT_PREFIX = 'gitatlas.draft.conflict:';
const REBASE_PREFIX = 'gitatlas.draft.rebase:';

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* 存储不可用或已满时不影响当前编辑 */ }
}
function remove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

function branchKey(repo: string, branch: string | null | undefined): string {
  return repo + '|' + (branch || '@detached');
}

export function loadCommitDraft(repo: string, branch: string | null | undefined): string {
  return read(COMMIT_PREFIX + branchKey(repo, branch)) ?? '';
}

export function saveCommitDraft(repo: string, branch: string | null | undefined, value: string): void {
  if (!value) { clearCommitDraft(repo, branch); return; }
  write(COMMIT_PREFIX + branchKey(repo, branch), value);
}

export function clearCommitDraft(repo: string, branch: string | null | undefined): void {
  remove(COMMIT_PREFIX + branchKey(repo, branch));
}

export function loadConflictDraft(repo: string, path: string): string | null {
  return read(CONFLICT_PREFIX + repo + ':' + path);
}

export function saveConflictDraft(repo: string, path: string, value: string): void {
  write(CONFLICT_PREFIX + repo + ':' + path, value);
}

export function clearConflictDraft(repo: string, path: string): void {
  remove(CONFLICT_PREFIX + repo + ':' + path);
}

export function pruneConflictDrafts(repo: string, keepPaths: string[]): void {
  const prefix = CONFLICT_PREFIX + repo + ':';
  const keep = new Set(keepPaths);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      if (!keep.has(key.slice(prefix.length))) localStorage.removeItem(key);
    }
  } catch { /* ignore */ }
}

export interface RebaseDraft {
  base: string;
  commits: RebasePlanCommit[];
  steps: RebaseStep[];
  messages: Record<string, string>;
}

const REBASE_ACTIONS: RebaseStep['action'][] = ['pick', 'reword', 'squash', 'fixup', 'drop'];

export function loadRebaseDraft(repo: string): RebaseDraft | null {
  const raw = read(REBASE_PREFIX + repo);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RebaseDraft>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.base !== 'string' || !Array.isArray(parsed.commits) || !Array.isArray(parsed.steps)) return null;
    if (!parsed.steps.every((s) => s && typeof s.sha === 'string' && REBASE_ACTIONS.includes(s.action))) return null;
    const messages: Record<string, string> = {};
    if (parsed.messages && typeof parsed.messages === 'object') {
      for (const [sha, msg] of Object.entries(parsed.messages)) {
        if (typeof msg === 'string') messages[sha] = msg;
      }
    }
    return { base: parsed.base, commits: parsed.commits, steps: parsed.steps, messages };
  } catch {
    return null;
  }
}

export function saveRebaseDraft(repo: string, draft: RebaseDraft): void {
  write(REBASE_PREFIX + repo, JSON.stringify(draft));
}

export function clearRebaseDraft(repo: string): void {
  remove(REBASE_PREFIX + repo);
}
