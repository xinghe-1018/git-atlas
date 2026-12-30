import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Activity, AlertTriangle, Archive, ChevronRight, Cloud, FolderGit2, GitBranch, GitCommitHorizontal, Loader2,
  Play, RefreshCw, ScrollText, Search, Sparkles, Star, Tag, Wrench, X,
} from 'lucide-react';
import type { CatalogEntry, RepoInfo, WorktreeStatus } from '@shared/types';
import { api, errorDetail, errorText, type ActionDef } from '../api';
import type { ViewKey } from '../view-types';
import { Modal } from './Modal';

export type PaletteMode = 'simple' | 'pro';

export interface QuickSwitcherProps {
  open: boolean;
  currentRepo?: string | null;
  onClose: () => void;
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  mode?: PaletteMode;
  currentView?: ViewKey | null;
  onNavigate?: (view: ViewKey) => void;
  onActionDone?: (action: ActionDef) => void;
}

interface PaletteView {
  key: string;
  view: ViewKey;
  label: string;
  hint: string;
  icon: typeof Activity;
}

export const PRO_PALETTE_VIEWS: readonly PaletteView[] = [
  { key: 'view-working', view: 'working', label: '工作台', hint: '查看改动、暂存与提交', icon: GitCommitHorizontal },
  { key: 'view-history', view: 'history', label: '提交历史', hint: '浏览提交、文件差异与行级追溯', icon: GitCommitHorizontal },
  { key: 'view-branches', view: 'branches', label: '分支', hint: '创建、切换、合并与删除分支', icon: GitBranch },
  { key: 'view-remotes', view: 'remotes', label: '远程仓库', hint: 'fetch / pull / push 与远端管理', icon: Cloud },
  { key: 'view-tags', view: 'tags', label: '标签', hint: '创建与删除标签', icon: Tag },
  { key: 'view-stash', view: 'stash', label: '储藏', hint: '暂存、取出与删除储藏', icon: Archive },
  { key: 'view-conflicts', view: 'conflicts', label: '冲突解决', hint: '处理合并/变基冲突与继续操作', icon: AlertTriangle },
  { key: 'view-tools', view: 'tools', label: '高级工具', hint: 'rebase、bisect、工作树等', icon: Wrench },
  { key: 'view-journal', view: 'journal', label: '操作日志', hint: '查看仓库操作记录', icon: ScrollText },
  { key: 'view-insights', view: 'insights', label: '项目数据', hint: '提交节奏、贡献者与仓库洞察', icon: Activity },
];

export const SIMPLE_PALETTE_VIEWS: readonly PaletteView[] = [
  { key: 'view-simple-working', view: 'working', label: '工作台', hint: '返回极简工作台', icon: Sparkles },
  { key: 'view-simple-insights', view: 'insights', label: '项目数据', hint: '查看提交节奏与仓库洞察', icon: Activity },
];

/** Safe low-risk subset exposed in simple mode (registered backend ids only). */
export const SIMPLE_SAFE_ACTION_IDS: readonly string[] = [
  'save', 'remote-fetch', 'remote-pull', 'remote-push', 'undo-save', 'undo-last', 'branch-create', 'stash-push',
];

/** Required params the command palette cannot infer inline; disable the row with a reason. */
export function actionDisabledReason(action: ActionDef): string | null {
  const missing = (action.params ?? []).filter((p) => p.required && p.default === undefined);
  if (missing.length === 0) return null;
  return '需要参数：' + missing.map((p) => p.label || p.name).join('、');
}

function matchesPaletteQuery(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = text.toLowerCase().replace(/\\/g, '/');
  return tokens.every((token) => haystack.includes(token));
}

export function visiblePaletteActions(actions: readonly ActionDef[], mode: PaletteMode, query: string): ActionDef[] {
  const tokens = queryTokens(query);
  return actions
    .filter((a) => mode === 'pro' || SIMPLE_SAFE_ACTION_IDS.includes(a.id))
    .filter((a) => matchesPaletteQuery([a.title, a.description || '', a.id, a.area].join('\n'), tokens));
}

type PaletteRow =
  | { kind: 'repo'; entry: CatalogEntry }
  | { kind: 'view'; item: PaletteView; active: boolean }
  | { kind: 'action'; action: ActionDef; disabledReason: string | null };

const LISTBOX_ID = 'qsw-listbox';
const MAX_RESULTS = 100;
const MAX_ACTION_RESULTS = 30;

function optionId(index: number): string {
  return `qsw-opt-${index}`;
}

/** Parent folder of a repository path, for the muted second line. Handles both slash styles. */
export function parentPathOf(repoPath: string): string {
  const raw = repoPath.trim();
  if (!raw) return '';
  if (/^[A-Za-z]:[\\/]?$/.test(raw) || raw === '/' || raw === '\\') return raw;
  const p = raw.replace(/[\\/]+$/, '');
  if (!p) return '';
  const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (idx < 0) return '';
  if (idx === 0) return p.slice(0, 1);
  const parent = p.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) return parent + (raw.includes('\\') ? '\\' : '/');
  return parent;
}

/** Windows-first path equality: case-insensitive, slash-agnostic, ignores trailing separators. */
export function sameRepoPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => {
    let s = p.trim().replace(/\//g, '\\');
    s = s.replace(/\\+$/, '');
    if (/^[a-z]:$/i.test(s)) s += '\\';
    return s.toLowerCase();
  };
  return norm(a) === norm(b);
}

function isOpenable(entry: CatalogEntry): boolean {
  // Missing folders, bare repositories and other non-worktree entries are never offered here.
  return entry.openable === true && entry.kind === 'worktree' && entry.exists !== false && entry.isRepo !== false;
}

function compareName(a: CatalogEntry, b: CatalogEntry): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.path.localeCompare(b.path);
}

/** Pinned first, then most recently opened, then discovered entries by name. */
export function sortCatalogEntries(entries: readonly CatalogEntry[]): CatalogEntry[] {
  const groupOf = (entry: CatalogEntry) => {
    if (entry.pinned) return 0;
    if (entry.lastOpened != null || entrySources(entry).includes('recent')) return 1;
    return 2;
  };
  return [...entries].sort((a, b) => {
    const ga = groupOf(a);
    const gb = groupOf(b);
    if (ga !== gb) return ga - gb;
    if (ga === 0) {
      const pa = a.pinnedAt ?? 0;
      const pb = b.pinnedAt ?? 0;
      if (pa !== pb) return pb - pa;
    }
    if (ga <= 1) {
      const la = a.lastOpened ?? 0;
      const lb = b.lastOpened ?? 0;
      if (la !== lb) return lb - la;
    }
    return compareName(a, b);
  });
}

function queryTokens(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/\\/g, '/'));
}

function matchesQuery(entry: CatalogEntry, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = (entry.name + '\n' + entry.path).toLowerCase().replace(/\\/g, '/');
  return tokens.every((token) => haystack.includes(token));
}

/** Openable entries filtered by name/path, in switcher order. Pure so it can be unit tested. */
export function visibleCatalogEntries(entries: readonly CatalogEntry[], query: string): CatalogEntry[] {
  const tokens = queryTokens(query);
  return sortCatalogEntries(
    entries.filter((entry) => Boolean(entry) && typeof entry.path === 'string' && isOpenable(entry) && matchesQuery(entry, tokens)),
  );
}

function entrySources(entry: CatalogEntry): string[] {
  return Array.isArray(entry.sources) ? entry.sources : [];
}

function entryLabel(entry: CatalogEntry, isCurrent: boolean): string {
  const bits = [entry.name, entry.path];
  if (isCurrent) bits.push('当前项目');
  if (entry.pinned) bits.push('已置顶');
  if (entry.lastOpened != null || entrySources(entry).includes('recent')) bits.push('最近打开过');
  if (entrySources(entry).includes('discovered')) bits.push('由扫描发现');
  return bits.join('，');
}

interface SwitcherError {
  message: string;
  detail?: string;
}

interface OpenFailure {
  entry: CatalogEntry;
  message: string;
  detail?: string;
}

/**
 * Global repository quick switcher (Ctrl/Cmd+K).
 *
 * Only openable worktree entries are listed; missing/bare/other entries are skipped. The modal
 * fetches the catalog fresh each time it opens, keeps the current repository untouched until
 * api.openRepo succeeds, and surfaces failures inline so the user can retry without losing the
 * modal or falling back to the boot-error screen. Focus starts in the search input, Arrow keys
 * drive the active option (aria-activedescendant), Enter opens, Escape is handled by Modal, and
 * Tab stays trapped inside Modal. On close the previous focus target is restored when still
 * connected; after switching repositories it falls back to the new topbar repository button.
 */
export function QuickSwitcher({
  open, currentRepo = null, onClose, onOpened, mode = 'pro', currentView = null, onNavigate, onActionDone,
}: QuickSwitcherProps) {
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<SwitcherError | null>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [openError, setOpenError] = useState<OpenFailure | null>(null);
  const [actions, setActions] = useState<ActionDef[]>([]);
  const [runningAction, setRunningAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ actionTitle: string; message: string; detail?: string } | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const everOpenedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const requestSeqRef = useRef(0);
  const openingRef = useRef(false);
  const runningActionRef = useRef(false);
  const actionsSeqRef = useRef(0);
  const actionsAbortRef = useRef<AbortController | null>(null);

  // Capture the trigger while rendering the closed -> open transition, before Modal moves focus.
  // Doing this during render (rather than in an effect) survives Modal's own focus handling and
  // StrictMode's mount/cleanup replay.
  if (open !== wasOpenRef.current) {
    if (open && typeof document !== 'undefined') {
      const active = document.activeElement;
      triggerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    wasOpenRef.current = open;
  }

  const loadCatalog = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.repoCatalog(true);
      if (seq !== loadSeqRef.current) return;
      setEntries(Array.isArray(res?.entries) ? res.entries : []);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setLoadError({ message: errorText(e) || '读取项目列表失败，请再试一次。', detail: errorDetail(e) });
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  // Backend Action Registry is optional during rollout: any failure (404, 400, offline)
  // silently hides the actions group while repo switching keeps working.
  const loadActions = useCallback(async () => {
    const seq = ++actionsSeqRef.current;
    actionsAbortRef.current?.abort();
    if (!currentRepo) {
      setActions([]);
      return;
    }
    const ctrl = new AbortController();
    actionsAbortRef.current = ctrl;
    try {
      const res = await api.actions(currentRepo, ctrl.signal);
      if (seq !== actionsSeqRef.current) return;
      setActions(Array.isArray(res?.actions) ? res.actions : []);
    } catch {
      if (seq === actionsSeqRef.current) setActions([]);
    }
  }, [currentRepo]);

  const handleClose = useCallback(() => {
    // Cancel any in-flight open synchronously; the open=false effect also bumps the sequence.
    requestSeqRef.current++;
    openingRef.current = false;
    onClose();
  }, [onClose]);

  const runAction = useCallback(async (action: ActionDef) => {
    if (!currentRepo || runningActionRef.current) return;
    runningActionRef.current = true;
    setRunningAction(action.id);
    setActionError(null);
    try {
      await api.runAction(action.id, { repo: currentRepo });
      runningActionRef.current = false;
      setRunningAction(null);
      onActionDone?.(action);
      handleClose();
    } catch (e) {
      runningActionRef.current = false;
      setRunningAction(null);
      setActionError({ actionTitle: action.title, message: errorText(e) || '操作失败', detail: errorDetail(e) });
    }
  }, [currentRepo, onActionDone, handleClose]);

  const openEntry = useCallback(async (entry: CatalogEntry) => {
    if (openingRef.current || !entry?.path) return;
    if (sameRepoPath(entry.path, currentRepo)) {
      handleClose();
      return;
    }
    const seq = ++requestSeqRef.current;
    openingRef.current = true;
    setOpeningPath(entry.path);
    setOpenError(null);
    let res: Awaited<ReturnType<typeof api.openRepo>>;
    try {
      res = await api.openRepo(entry.path);
    } catch (e) {
      if (seq !== requestSeqRef.current) return;
      openingRef.current = false;
      setOpeningPath(null);
      setOpenError({ entry, message: errorText(e) || '没能打开这个项目，请再试一次。', detail: errorDetail(e) });
      return;
    }
    if (seq !== requestSeqRef.current) return;
    openingRef.current = false;
    setOpeningPath(null);
    // Use the Shell's existing openRepo so repo/info/status, gitatlas.repo, view reset and the
    // simple-mode key remount all behave exactly like a normal open.
    onOpened(res.repo, res.status ?? null);
    handleClose();
  }, [currentRepo, handleClose, onOpened]);

  // Open lifecycle: fetch fresh catalog, reset transient UI, focus the search input, lock body
  // scroll; on close restore focus (or fall back to the repository button after a switch).
  useEffect(() => {
    if (!open) {
      loadSeqRef.current++;
      requestSeqRef.current++;
      openingRef.current = false;
      setLoading(false);
      actionsSeqRef.current++;
      actionsAbortRef.current?.abort();
      runningActionRef.current = false;
      setRunningAction(null);
      setActionError(null);
      if (!everOpenedRef.current) return undefined;
      const trigger = triggerRef.current;
      triggerRef.current = null;
      const timer = window.setTimeout(() => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        if (document.querySelector('.modal-overlay:not([aria-hidden="true"])')) return;
        if (trigger && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
          return;
        }
        const fallback = document.querySelector<HTMLElement>('.sm-repo-btn, .repo-switch');
        if (fallback && fallback.isConnected) fallback.focus({ preventScroll: true });
      }, 60);
      return () => window.clearTimeout(timer);
    }

    everOpenedRef.current = true;
    setQuery('');
    setActiveIndex(0);
    setOpenError(null);
    setOpeningPath(null);
    openingRef.current = false;
    runningActionRef.current = false;
    setRunningAction(null);
    setActionError(null);
    void loadCatalog();
    void loadActions();
    inputRef.current?.focus({ preventScroll: true });

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      actionsAbortRef.current?.abort();
    };
  }, [open, loadCatalog, loadActions]);

  const visible = useMemo(() => visibleCatalogEntries(entries, query), [entries, query]);
  const shown = useMemo(() => visible.slice(0, MAX_RESULTS), [visible]);
  const hiddenCount = useMemo(() => entries.filter((entry) => !isOpenable(entry)).length, [entries]);
  const commandsAvailable = Boolean(currentRepo) && typeof onNavigate === 'function';
  const viewRows = useMemo(() => {
    if (!commandsAvailable) return [];
    const list = mode === 'simple' ? SIMPLE_PALETTE_VIEWS : PRO_PALETTE_VIEWS;
    const tokens = queryTokens(query);
    return list
      .filter((item) => matchesPaletteQuery(item.label + '\n' + item.hint, tokens))
      .map((item) => ({ kind: 'view' as const, item, active: item.view === currentView }));
  }, [commandsAvailable, currentView, mode, query]);
  const matchingActions = useMemo(() => (
    currentRepo ? visiblePaletteActions(actions, mode, query) : []
  ), [currentRepo, actions, mode, query]);
  const actionRows = useMemo(() => (
    matchingActions.slice(0, MAX_ACTION_RESULTS).map((action) => ({
      kind: 'action' as const,
      action,
      disabledReason: actionDisabledReason(action),
    }))
  ), [matchingActions]);
  const rows: PaletteRow[] = [
    ...shown.map((entry) => ({ kind: 'repo' as const, entry })),
    ...viewRows,
    ...actionRows,
  ];
  const active = rows.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), rows.length - 1);

  useEffect(() => {
    setActiveIndex((i) => {
      if (rows.length === 0) return 0;
      return Math.min(Math.max(i, 0), rows.length - 1);
    });
  }, [rows.length]);

  useEffect(() => {
    if (!open || active < 0) return;
    const el = document.getElementById(optionId(active));
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [open, active, query, rows.length]);

  const resetSearch = useCallback(() => {
    setQuery('');
    setActiveIndex(0);
    setOpenError(null);
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleInputChange = useCallback((value: string) => {
    setQuery(value);
    setActiveIndex(0);
    setOpenError(null);
    setActionError(null);
  }, []);

  const activateRow = (row: PaletteRow | undefined, index?: number) => {
    if (!row || openingRef.current || runningActionRef.current) return;
    if (index !== undefined) setActiveIndex(index);
    if (row.kind === 'repo') {
      void openEntry(row.entry);
      return;
    }
    if (row.kind === 'view') {
      handleClose();
      onNavigate?.(row.item.view);
      return;
    }
    if (row.disabledReason) return;
    void runAction(row.action);
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    const composing = e.nativeEvent.isComposing || e.keyCode === 229;
    if (composing) {
      // Never let IME confirmation / cancel keys open or close the dialog.
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.stopPropagation();
        e.nativeEvent.stopPropagation();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (openingRef.current || runningActionRef.current || rows.length === 0) return;
      setActiveIndex((prev) => {
        const cur = Math.min(Math.max(prev, 0), rows.length - 1);
        return e.key === 'ArrowDown' ? (cur + 1) % rows.length : (cur - 1 + rows.length) % rows.length;
      });
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      if (openingRef.current || runningActionRef.current || rows.length === 0) return;
      setActiveIndex(e.key === 'Home' ? 0 : rows.length - 1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (openingRef.current || runningActionRef.current || rows.length === 0) return;
      activateRow(rows[active] ?? rows[0], active >= 0 ? active : 0);
    }
  };

  if (!open) return null;

  const metaParts: string[] = [];
  if (entries.length > 0 || (!loading && !loadError && visible.length > 0)) {
    metaParts.push(`${visible.length} 个可打开项目`);
    if (hiddenCount > 0) metaParts.push(`已跳过 ${hiddenCount} 个不可用项目`);
    if (loading) metaParts.push('正在刷新');
    if (visible.length > shown.length) metaParts.push(`仅显示前 ${shown.length} 个，继续输入缩小范围`);
  }
  if (commandsAvailable) metaParts.push(`${viewRows.length} 个视图`);
  if (currentRepo && matchingActions.length > 0) {
    metaParts.push(`${matchingActions.length} 个动作`);
    if (matchingActions.length > actionRows.length) metaParts.push(`动作仅显示前 ${actionRows.length} 个，继续输入缩小范围`);
  }

  const searching = query.trim().length > 0;
  const hasList = rows.length > 0;
  const showInitialLoading = loading && entries.length === 0;
  const showLoadErrorBlock = Boolean(loadError) && entries.length === 0;
  const showEmptyBlock = !loading && !loadError && entries.length === 0 && rows.length === 0;
  const showNoMatchBlock = !loading && !loadError && entries.length > 0 && rows.length === 0;

  const footer = (
    <div className="qsw-foot">
      <span className="qsw-foot__group"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
      <span className="qsw-foot__group"><kbd>Enter</kbd> 打开 / 执行</span>
      <span className="qsw-foot__group"><kbd>Esc</kbd> 关闭</span>
      <span className="qsw-foot__group qsw-foot__group--end"><kbd>Tab</kbd> 切换按钮</span>
    </div>
  );

  return (
    <Modal
      title="命令面板"
      icon={<FolderGit2 size={16} aria-hidden="true" />}
      onClose={handleClose}
      size="wide"
      footer={footer}
    >
      <div className="qsw">
        <div className="qsw__search">
          <Search size={15} className="qsw__search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            id="qsw-search"
            className="qsw__input"
            type="text"
            role="combobox"
            aria-label="搜索项目、视图或动作"
            aria-expanded={true}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            placeholder="搜索项目、视图或动作…"
            value={query}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          {loading && <Loader2 size={14} className="qsw-spin qsw__spinner" aria-hidden="true" />}
          {query && (
            <button
              type="button"
              className="qsw__clear"
              aria-label="清空搜索"
              title="清空搜索"
              onMouseDown={(e) => e.preventDefault()}
              onClick={resetSearch}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>

        {(metaParts.length > 0 || loading) && (
          <div className="qsw__meta" aria-live="polite">
            {metaParts.length > 0
              ? metaParts.join(' · ')
              : '正在读取本地仓库…'}
          </div>
        )}

        {loadError && entries.length > 0 && (
          <div className="qsw__alert" role="alert">
            <AlertTriangle size={15} className="qsw__alert-icon" aria-hidden="true" />
            <div className="qsw__alert-body">
              <div className="qsw__alert-title">读取项目列表失败</div>
              <div className="qsw__alert-msg">{loadError.message}</div>
              {loadError.detail && loadError.detail !== loadError.message && (
                <details className="qsw-details">
                  <summary>详情</summary>
                  <pre>{loadError.detail}</pre>
                </details>
              )}
            </div>
            <button type="button" className="qsw-btn" disabled={loading} onClick={() => void loadCatalog()}>
              {loading ? <Loader2 size={13} className="qsw-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
              重试
            </button>
          </div>
        )}

        {openError && (
          <div className="qsw__alert" role="alert">
            <AlertTriangle size={15} className="qsw__alert-icon" aria-hidden="true" />
            <div className="qsw__alert-body">
              <div className="qsw__alert-title">没能打开「{openError.entry.name}」</div>
              <div className="qsw__alert-msg">{openError.message}</div>
              {openError.detail && openError.detail !== openError.message && (
                <details className="qsw-details">
                  <summary>详情</summary>
                  <pre>{openError.detail}</pre>
                </details>
              )}
            </div>
            <button
              type="button"
              className="qsw-btn qsw-btn--primary"
              disabled={openingPath !== null}
              onClick={() => { if (openError && !openingRef.current) void openEntry(openError.entry); }}
            >
              {openingPath === openError.entry.path
                ? <Loader2 size={13} className="qsw-spin" aria-hidden="true" />
                : <RefreshCw size={13} aria-hidden="true" />}
              {openingPath === openError.entry.path ? '正在重试…' : '重试'}
            </button>
          </div>
        )}

        {actionError && (
          <div className="qsw__alert" role="alert">
            <AlertTriangle size={15} className="qsw__alert-icon" aria-hidden="true" />
            <div className="qsw__alert-body">
              <div className="qsw__alert-title">执行「{actionError.actionTitle}」失败</div>
              <div className="qsw__alert-msg">{actionError.message}</div>
              {actionError.detail && actionError.detail !== actionError.message && (
                <details className="qsw-details">
                  <summary>详情</summary>
                  <pre>{actionError.detail}</pre>
                </details>
              )}
            </div>
          </div>
        )}

        <div className="qsw__body">
          {showInitialLoading && (
            <div className="qsw-skeleton" aria-hidden="true">
              <div className="qsw-skeleton__row" />
              <div className="qsw-skeleton__row" />
              <div className="qsw-skeleton__row" />
            </div>
          )}

          {showLoadErrorBlock && loadError && (
            <div className="qsw-state qsw-state--error" role="alert">
              <span className="qsw-state__icon"><AlertTriangle size={17} aria-hidden="true" /></span>
              <div className="qsw-state__title">读取项目列表失败</div>
              <div className="qsw-state__text">{loadError.message}</div>
              {loadError.detail && loadError.detail !== loadError.message && (
                <details className="qsw-details">
                  <summary>详情</summary>
                  <pre>{loadError.detail}</pre>
                </details>
              )}
              <button type="button" className="qsw-btn qsw-btn--primary" disabled={loading} onClick={() => void loadCatalog()}>
                {loading ? <Loader2 size={13} className="qsw-spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
                {loading ? '正在重试…' : '重试'}
              </button>
            </div>
          )}

          {showEmptyBlock && (
            <div className="qsw-state">
              <span className="qsw-state__icon"><FolderGit2 size={17} aria-hidden="true" /></span>
              <div className="qsw-state__title">还没有可打开的仓库</div>
              <div className="qsw-state__text">先在欢迎页添加或扫描本机项目，之后就能在这里快速切换。</div>
            </div>
          )}

          {showNoMatchBlock && (
            <div className="qsw-state">
              <span className="qsw-state__icon"><Search size={17} aria-hidden="true" /></span>
              <div className="qsw-state__title">没有匹配的项目</div>
              <div className="qsw-state__text">
                {searching ? `没有找到包含「${query.trim()}」的项目名或路径。` : '换个关键词试试。'}
              </div>
              {searching && (
                <button type="button" className="qsw-btn" onClick={resetSearch}>清空搜索</button>
              )}
            </div>
          )}

          <div
            id={LISTBOX_ID}
            role="listbox"
            aria-label="项目、视图与动作"
            aria-busy={loading || Boolean(openingPath) || Boolean(runningAction) || undefined}
            className={'qsw__list' + (openingPath || runningAction ? ' is-busy' : '') + (!hasList ? ' is-empty' : '')}
          >
            {rows.map((row, index) => {
              const header = index === 0 || rows[index - 1].kind !== row.kind ? (
                <div className="qsw__section" role="presentation">
                  {row.kind === 'repo' ? '项目' : row.kind === 'view' ? '视图' : '动作'}
                </div>
              ) : null;

              if (row.kind === 'repo') {
                const entry = row.entry;
                const isCurrent = sameRepoPath(entry.path, currentRepo);
                const isOpening = openingPath === entry.path;
                const sources = entrySources(entry);
                const isRecent = entry.lastOpened != null || sources.includes('recent');
                const isScanned = sources.includes('discovered');
                return (
                  <Fragment key={'repo:' + entry.path}>
                    {header}
                    <div
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === active}
                      aria-label={entryLabel(entry, isCurrent)}
                      className={
                        'qsw-row' +
                        (index === active ? ' is-active' : '') +
                        (isCurrent ? ' is-current' : '') +
                        (entry.pinned ? ' is-pinned' : '') +
                        (isOpening ? ' is-opening' : '')
                      }
                      onMouseMove={() => {
                        if (!openingRef.current && !runningActionRef.current && active !== index) setActiveIndex(index);
                      }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        if (openingRef.current || runningActionRef.current) return;
                        setActiveIndex(index);
                        void openEntry(entry);
                      }}
                    >
                      <span className="qsw-row__icon" aria-hidden="true">
                        {entry.pinned ? <Star size={15} fill="currentColor" /> : <FolderGit2 size={15} />}
                      </span>
                      <span className="qsw-row__main">
                        <span className="qsw-row__title">
                          <span className="qsw-row__name" title={entry.name}>{entry.name}</span>
                          {isCurrent && <span className="qsw-row__badge qsw-row__badge--current">当前</span>}
                          {entry.pinned && <span className="qsw-row__badge qsw-row__badge--pin">置顶</span>}
                          {isRecent && <span className="qsw-row__badge">最近</span>}
                          {isScanned && <span className="qsw-row__badge">扫描</span>}
                        </span>
                        <span className="qsw-row__path" title={entry.path}>{parentPathOf(entry.path) || entry.path}</span>
                      </span>
                      <span className="qsw-row__state">
                        {isOpening ? (
                          <>
                            <Loader2 size={13} className="qsw-spin" aria-hidden="true" />
                            <span>正在打开…</span>
                          </>
                        ) : (
                          <ChevronRight size={14} className="qsw-row__chev" aria-hidden="true" />
                        )}
                      </span>
                    </div>
                  </Fragment>
                );
              }

              if (row.kind === 'view') {
                const Icon = row.item.icon;
                const isCurrentView = row.active;
                return (
                  <Fragment key={row.item.key}>
                    {header}
                    <div
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === active}
                      aria-label={row.item.label}
                      className={
                        'qsw-row qsw-row--command' +
                        (index === active ? ' is-active' : '') +
                        (isCurrentView ? ' is-current' : '')
                      }
                      onMouseMove={() => {
                        if (!openingRef.current && !runningActionRef.current && active !== index) setActiveIndex(index);
                      }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => activateRow(row, index)}
                    >
                      <span className="qsw-row__icon" aria-hidden="true"><Icon size={15} /></span>
                      <span className="qsw-row__main">
                        <span className="qsw-row__title">
                          <span className="qsw-row__name">{row.item.label}</span>
                          {isCurrentView && <span className="qsw-row__badge qsw-row__badge--current">当前</span>}
                        </span>
                        <span className="qsw-row__path">{row.item.hint}</span>
                      </span>
                      <span className="qsw-row__state">
                        <ChevronRight size={14} className="qsw-row__chev" aria-hidden="true" />
                      </span>
                    </div>
                  </Fragment>
                );
              }

              const isRunning = runningAction === row.action.id;
              const isDisabled = Boolean(row.disabledReason) || (runningAction !== null && !isRunning);
              const Icon = Play;
              return (
                <Fragment key={'action:' + row.action.id}>
                  {header}
                  <div
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    aria-disabled={isDisabled || undefined}
                    aria-label={row.action.title + (row.disabledReason ? '（' + row.disabledReason + '）' : '')}
                    className={
                      'qsw-row qsw-row--command' +
                      (index === active ? ' is-active' : '') +
                      (isDisabled ? ' is-disabled' : '') +
                      (isRunning ? ' is-opening' : '')
                    }
                    onMouseMove={() => {
                      if (!openingRef.current && !runningActionRef.current && active !== index) setActiveIndex(index);
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      if (!isDisabled && !runningActionRef.current) activateRow(row, index);
                    }}
                  >
                    <span className="qsw-row__icon" aria-hidden="true">
                      {isRunning ? <Loader2 size={14} className="qsw-spin" /> : <Icon size={14} />}
                    </span>
                    <span className="qsw-row__main">
                      <span className="qsw-row__title">
                        <span className="qsw-row__name">{row.action.title}</span>
                        {row.action.undoable && <span className="qsw-row__badge">可撤销</span>}
                        {row.action.risk === 'destructive' && <span className="qsw-row__badge qsw-row__badge--warn">高风险</span>}
                        {row.action.risk === 'remote' && <span className="qsw-row__badge">远端</span>}
                      </span>
                      <span className="qsw-row__path">
                        {row.disabledReason || row.action.description || row.action.area}
                      </span>
                    </span>
                    <span className="qsw-row__state">
                      {isRunning ? (
                        <>
                          <Loader2 size={13} className="qsw-spin" aria-hidden="true" />
                          <span>正在执行…</span>
                        </>
                      ) : (
                        <ChevronRight size={14} className="qsw-row__chev" aria-hidden="true" />
                      )}
                    </span>
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>
    </Modal>
  );
}

export default QuickSwitcher;
