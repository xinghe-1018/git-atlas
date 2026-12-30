import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, Archive, ChevronRight, Cloud, FileText, FolderGit2, GitBranch, GitCommitHorizontal, GitCompareArrows,
  Keyboard, Loader2, Moon, Play, RefreshCw, ScrollText, Search, Settings, Sparkles, Star, Sun, Tag, Wrench, X,
} from 'lucide-react';
import type { BranchInfo, CatalogEntry, CommitSummary, RepoInfo, TagInfo, WorktreeStatus } from '@shared/types';
import { api, errorDetail, errorText, type ActionDef } from '../api';
import { relTime } from '../lib/format';
import { openSettings, openShortcuts } from '../lib/settings';
import type { ViewKey } from '../view-types';
import { ActionParamsModal } from './ActionParamsModal';
import { Modal } from './Modal';

export type PaletteMode = 'simple' | 'pro';

export interface QuickSwitcherProps {
  open: boolean;
  currentRepo?: string | null;
  onClose: () => void;
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  mode?: PaletteMode;
  currentView?: ViewKey | null;
  /** 'files'（Ctrl+P）只列文件；默认 'all' 同时列项目、视图、动作、命令与仓库数据。 */
  focus?: 'all' | 'files';
  onNavigate?: (view: ViewKey) => void;
  onActionDone?: (action: ActionDef) => void;
}

interface PaletteView {
  key: string;
  view: ViewKey;
  label: string;
  hint?: string;
  icon: typeof Activity;
}

export const PRO_PALETTE_VIEWS: readonly PaletteView[] = [
  { key: 'view-working', view: 'working', label: '工作台', icon: GitCommitHorizontal },
  { key: 'view-history', view: 'history', label: '提交历史', icon: GitCommitHorizontal },
  { key: 'view-branches', view: 'branches', label: '分支', icon: GitBranch },
  { key: 'view-remotes', view: 'remotes', label: '远程仓库', icon: Cloud },
  { key: 'view-tags', view: 'tags', label: '标签', icon: Tag },
  { key: 'view-stash', view: 'stash', label: '储藏', icon: Archive },
  { key: 'view-conflicts', view: 'conflicts', label: '冲突解决', icon: AlertTriangle },
  { key: 'view-tools', view: 'tools', label: '高级工具', icon: Wrench },
  { key: 'view-journal', view: 'journal', label: '操作日志', icon: ScrollText },
  { key: 'view-insights', view: 'insights', label: '项目数据', icon: Activity },
  { key: 'view-project-compare', view: 'project-compare', label: '项目对比', icon: GitCompareArrows },
];

export const SIMPLE_PALETTE_VIEWS: readonly PaletteView[] = [
  { key: 'view-simple-working', view: 'working', label: '工作台', icon: Sparkles },
  { key: 'view-simple-insights', view: 'insights', label: '项目数据', icon: Activity },
  { key: 'view-simple-project-compare', view: 'project-compare', label: '项目对比', icon: GitCompareArrows },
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

type PaletteCommand = {
  id: string;
  label: string;
  hint?: string;
  keywords: string;
  icon: typeof Activity;
  run: () => void;
};

type PaletteRow =
  | { kind: 'repo'; entry: CatalogEntry }
  | { kind: 'file'; path: string; name: string; dir: string }
  | { kind: 'branch'; branch: BranchInfo }
  | { kind: 'tag'; tag: TagInfo }
  | { kind: 'commit'; commit: CommitSummary }
  | { kind: 'command'; command: PaletteCommand }
  | { kind: 'view'; item: PaletteView; active: boolean }
  | { kind: 'action'; action: ActionDef; paramsNote: string | null };

const LISTBOX_ID = 'qsw-listbox';
const MAX_RESULTS = 100;
const MAX_ACTION_RESULTS = 30;
export const MAX_FILE_RESULTS = 30;
const REPO_PALETTE_CACHE_TTL = 30_000;

interface RepoPaletteData {
  files: string[];
  branches: BranchInfo[];
  tags: TagInfo[];
  commits: CommitSummary[];
}

interface RepoPaletteCacheEntry extends RepoPaletteData {
  at: number;
}

const repoPaletteCache = new Map<string, RepoPaletteCacheEntry>();
const repoPaletteInFlight = new Map<string, Promise<RepoPaletteData>>();

function repoCacheKey(repo: string): string {
  return repo.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export function readRepoPaletteCache(repo: string, now = Date.now()): RepoPaletteData | null {
  const entry = repoPaletteCache.get(repoCacheKey(repo));
  if (!entry || now - entry.at >= REPO_PALETTE_CACHE_TTL) return null;
  return { files: entry.files, branches: entry.branches, tags: entry.tags, commits: entry.commits };
}

function writeRepoPaletteCache(repo: string, data: RepoPaletteData): void {
  repoPaletteCache.set(repoCacheKey(repo), { at: Date.now(), ...data });
}

/** 测试/手动刷新用：清空按仓库缓存的文件、分支、标签与提交。 */
export function clearRepoPaletteCache(): void {
  repoPaletteCache.clear();
  repoPaletteInFlight.clear();
}

function fetchRepoPaletteData(repo: string): Promise<RepoPaletteData> {
  const key = repoCacheKey(repo);
  const existing = repoPaletteInFlight.get(key);
  if (existing) return existing;
  const promise = Promise.allSettled([
    api.files(repo),
    api.listBranches(repo),
    api.listTags(repo),
    api.log(repo, { limit: 40 }),
  ]).then(([filesRes, branchesRes, tagsRes, logRes]): RepoPaletteData => {
    const data: RepoPaletteData = {
      files: filesRes.status === 'fulfilled' && Array.isArray(filesRes.value?.files)
        ? filesRes.value.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : [],
      branches: branchesRes.status === 'fulfilled' && Array.isArray(branchesRes.value?.local)
        ? branchesRes.value.local
        : [],
      tags: tagsRes.status === 'fulfilled' && Array.isArray(tagsRes.value?.tags)
        ? tagsRes.value.tags
        : [],
      commits: logRes.status === 'fulfilled' && Array.isArray(logRes.value?.commits)
        ? logRes.value.commits.slice(0, 40)
        : [],
    };
    writeRepoPaletteCache(repo, data);
    return data;
  }).catch((): RepoPaletteData => ({ files: [], branches: [], tags: [], commits: [] }))
    .finally(() => { repoPaletteInFlight.delete(key); });
  repoPaletteInFlight.set(key, promise);
  return promise;
}

/** 文件路径的文件名（兼容正反斜杠）。 */
export function fileBasenameOf(path: string): string {
  const p = path.replace(/\\/g, '/');
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

/** 文件路径所在目录；根目录文件返回空字符串。 */
export function fileDirOf(path: string): string {
  const p = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : '';
}

/** 按查询词过滤文件；文件名命中优先，其次按原顺序，最多返回 limit 条。 */
export function filterPaletteFiles(files: readonly string[], query: string, limit = MAX_FILE_RESULTS): string[] {
  const tokens = queryTokens(query);
  const matched = files
    .filter((f) => typeof f === 'string' && f.trim().length > 0)
    .filter((f) => {
      const haystack = f.toLowerCase().replace(/\\/g, '/');
      return tokens.every((t) => haystack.includes(t));
    });
  if (tokens.length === 0) return matched.slice(0, limit);
  const scored = matched.map((path, index) => {
    const base = fileBasenameOf(path).toLowerCase();
    let score = 3;
    if (tokens.every((t) => base.includes(t))) score = 0;
    else if (tokens.some((t) => base.startsWith(t))) score = 1;
    else if (tokens.some((t) => base.includes(t))) score = 2;
    return { path, score, index };
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map((x) => x.path);
}

function currentTheme(): 'light' | 'dark' {
  const raw = typeof document !== 'undefined' ? document.documentElement.dataset.theme : undefined;
  return raw === 'light' ? 'light' : 'dark';
}

function dispatchPaletteEvent(name: string, detail?: unknown): void {
  try {
    window.dispatchEvent(new CustomEvent(name, detail === undefined ? undefined : { detail }));
  } catch { /* ignore */ }
}

function buildPaletteCommands(): PaletteCommand[] {
  const current = currentTheme();
  const next = current === 'light' ? 'dark' : 'light';
  const nextLabel = next === 'light' ? '浅色' : '深色';
  return [
    {
      id: 'command-theme',
      label: '切换到' + nextLabel + '主题',
      keywords: '主题 浅色 深色 暗色 明亮 外观 theme dark light',
      icon: next === 'light' ? Sun : Moon,
      run: () => dispatchPaletteEvent('gitatlas:theme', { theme: next }),
    },
    {
      id: 'command-mode-simple',
      label: '切换到极简模式',
      keywords: '极简 专业 模式 简单 simple pro mode',
      icon: Sparkles,
      run: () => dispatchPaletteEvent('gitatlas:set-mode', { mode: 'simple' }),
    },
    {
      id: 'command-mode-pro',
      label: '切换到专业模式',
      keywords: '极简 专业 模式 简单 simple pro mode',
      icon: Wrench,
      run: () => dispatchPaletteEvent('gitatlas:set-mode', { mode: 'pro' }),
    },
    {
      id: 'command-settings',
      label: '打开设置',
      keywords: '设置 偏好 配置 身份 settings preference',
      icon: Settings,
      run: () => openSettings(),
    },
    {
      id: 'command-shortcuts',
      label: '查看快捷键',
      keywords: '快捷键 键盘 帮助 shortcuts keys',
      icon: Keyboard,
      run: () => openShortcuts(),
    },
  ];
}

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
  open, currentRepo = null, onClose, onOpened, mode = 'pro', currentView = null, focus = 'all', onNavigate, onActionDone,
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
  const [repoData, setRepoData] = useState<(RepoPaletteData & { repo: string }) | null>(null);
  const [repoLoading, setRepoLoading] = useState(false);
  const [paramsAction, setParamsAction] = useState<ActionDef | null>(null);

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
  const repoSeqRef = useRef(0);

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

  // 文件 / 分支 / 标签 / 提交：仓库存在时并行读取，单项失败静默降级为空，按仓库缓存 30s。
  const loadRepoData = useCallback(async () => {
    const seq = ++repoSeqRef.current;
    if (!currentRepo) {
      setRepoData(null);
      setRepoLoading(false);
      return;
    }
    const cached = readRepoPaletteCache(currentRepo);
    if (cached) {
      setRepoData({ repo: currentRepo, ...cached });
      setRepoLoading(false);
      return;
    }
    const repo = currentRepo;
    setRepoLoading(true);
    try {
      const data = await fetchRepoPaletteData(repo);
      if (seq !== repoSeqRef.current) return;
      setRepoData({ repo, ...data });
    } catch {
      if (seq === repoSeqRef.current) setRepoData({ repo, files: [], branches: [], tags: [], commits: [] });
    } finally {
      if (seq === repoSeqRef.current) setRepoLoading(false);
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

  const handleParamsDone = useCallback((action: ActionDef) => {
    setParamsAction(null);
    onActionDone?.(action);
    handleClose();
  }, [onActionDone, handleClose]);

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
      repoSeqRef.current++;
      openingRef.current = false;
      setLoading(false);
      setRepoLoading(false);
      setParamsAction(null);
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
    setParamsAction(null);
    openingRef.current = false;
    runningActionRef.current = false;
    setRunningAction(null);
    setActionError(null);
    if (focus !== 'files') void loadCatalog();
    void loadActions();
    void loadRepoData();
    inputRef.current?.focus({ preventScroll: true });

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      actionsAbortRef.current?.abort();
    };
  }, [open, focus, loadCatalog, loadActions, loadRepoData]);

  const visible = useMemo(() => visibleCatalogEntries(entries, query), [entries, query]);
  const shown = useMemo(() => visible.slice(0, MAX_RESULTS), [visible]);
  const hiddenCount = useMemo(() => entries.filter((entry) => !isOpenable(entry)).length, [entries]);
  const filesOnly = focus === 'files';
  const activeRepoData = repoData && sameRepoPath(repoData.repo, currentRepo) ? repoData : null;
  const commands = useMemo(() => {
    const tokens = queryTokens(query);
    return buildPaletteCommands().filter((command) =>
      matchesPaletteQuery([command.label, command.hint ?? '', command.keywords].join('\n'), tokens),
    );
  }, [query]);
  const allFileMatches = useMemo(() => (
    activeRepoData ? filterPaletteFiles(activeRepoData.files, query, Number.MAX_SAFE_INTEGER) : []
  ), [activeRepoData, query]);
  const shownFileMatches = useMemo(() => allFileMatches.slice(0, MAX_FILE_RESULTS), [allFileMatches]);
  const branchMatches = useMemo(() => {
    if (filesOnly || !activeRepoData) return [];
    const tokens = queryTokens(query);
    return activeRepoData.branches.filter((branch) =>
      matchesPaletteQuery([branch.name, branch.upstream || '', branch.current ? '当前' : '', '分支 branch'].join('\n'), tokens),
    );
  }, [filesOnly, activeRepoData, query]);
  const tagMatches = useMemo(() => {
    if (filesOnly || !activeRepoData) return [];
    const tokens = queryTokens(query);
    return activeRepoData.tags.filter((tag) =>
      matchesPaletteQuery([tag.name, tag.message || '', tag.subject || '', '标签 tag'].join('\n'), tokens),
    );
  }, [filesOnly, activeRepoData, query]);
  const commitMatches = useMemo(() => {
    if (filesOnly || !activeRepoData) return [];
    const tokens = queryTokens(query);
    return activeRepoData.commits.filter((commit) =>
      matchesPaletteQuery([commit.subject, commit.shortSha, commit.sha, commit.author?.name || '', commit.date || '', '提交 commit'].join('\n'), tokens),
    );
  }, [filesOnly, activeRepoData, query]);
  const commandsAvailable = Boolean(currentRepo) && typeof onNavigate === 'function';
  const viewRows = useMemo(() => {
    if (!commandsAvailable) return [];
    const list = mode === 'simple' ? SIMPLE_PALETTE_VIEWS : PRO_PALETTE_VIEWS;
    const tokens = queryTokens(query);
    return list
      .filter((item) => matchesPaletteQuery(item.label + '\n' + (item.hint ?? ''), tokens))
      .map((item) => ({ kind: 'view' as const, item, active: item.view === currentView }));
  }, [commandsAvailable, currentView, mode, query]);
  const matchingActions = useMemo(() => (
    currentRepo ? visiblePaletteActions(actions, mode, query) : []
  ), [currentRepo, actions, mode, query]);
  const actionRows = useMemo(() => (
    matchingActions.slice(0, MAX_ACTION_RESULTS).map((action) => ({
      kind: 'action' as const,
      action,
      paramsNote: actionDisabledReason(action),
    }))
  ), [matchingActions]);
  const rows: PaletteRow[] = [];
  if (filesOnly) {
    for (const path of shownFileMatches) {
      rows.push({ kind: 'file', path, name: fileBasenameOf(path), dir: fileDirOf(path) });
    }
  } else {
    rows.push(...shown.map((entry) => ({ kind: 'repo' as const, entry })));
    rows.push(...commands.map((command) => ({ kind: 'command' as const, command })));
    rows.push(...viewRows);
    rows.push(...actionRows);
    for (const path of shownFileMatches) {
      rows.push({ kind: 'file', path, name: fileBasenameOf(path), dir: fileDirOf(path) });
    }
    for (const branch of branchMatches) rows.push({ kind: 'branch', branch });
    for (const tag of tagMatches) rows.push({ kind: 'tag', tag });
    for (const commit of commitMatches) rows.push({ kind: 'commit', commit });
  }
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
    if (row.kind === 'file') {
      handleClose();
      dispatchPaletteEvent('gitatlas:open-file', { path: row.path });
      return;
    }
    if (row.kind === 'branch') {
      handleClose();
      onNavigate?.('branches');
      return;
    }
    if (row.kind === 'tag') {
      handleClose();
      onNavigate?.('tags');
      return;
    }
    if (row.kind === 'commit') {
      const sha = row.commit.sha;
      handleClose();
      onNavigate?.('history');
      window.setTimeout(() => dispatchPaletteEvent('gitatlas:history-focus', { sha }), 50);
      return;
    }
    if (row.kind === 'command') {
      handleClose();
      row.command.run();
      return;
    }
    if (row.kind === 'view') {
      handleClose();
      onNavigate?.(row.item.view);
      return;
    }
    // 带必填参数的动作不再禁用：打开参数弹窗补全必填项；无必填参数的动作用默认值直接执行。
    if ((row.action.params ?? []).some((p) => p.required)) {
      setActionError(null);
      setParamsAction(row.action);
      return;
    }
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
  if (filesOnly) {
    if (currentRepo && activeRepoData) {
      metaParts.push(`${allFileMatches.length} 个文件`);
      if (allFileMatches.length > shownFileMatches.length) {
        metaParts.push(`仅显示前 ${shownFileMatches.length} 个，继续输入缩小范围`);
      }
      if (repoLoading) metaParts.push('正在刷新');
    }
  } else {
    if (entries.length > 0 || (!loading && !loadError && visible.length > 0)) {
      metaParts.push(`${visible.length} 个可打开项目`);
      if (hiddenCount > 0) metaParts.push(`已跳过 ${hiddenCount} 个不可用项目`);
      if (loading) metaParts.push('正在刷新');
      if (visible.length > shown.length) metaParts.push(`仅显示前 ${shown.length} 个，继续输入缩小范围`);
    }
    if (commands.length > 0) metaParts.push(`${commands.length} 个命令`);
    if (commandsAvailable) metaParts.push(`${viewRows.length} 个视图`);
    if (currentRepo && matchingActions.length > 0) {
      metaParts.push(`${matchingActions.length} 个动作`);
      if (matchingActions.length > actionRows.length) metaParts.push(`动作仅显示前 ${actionRows.length} 个，继续输入缩小范围`);
    }
    if (activeRepoData) {
      if (allFileMatches.length > 0) {
        metaParts.push(`${allFileMatches.length} 个文件`);
        if (allFileMatches.length > shownFileMatches.length) metaParts.push(`文件仅显示前 ${shownFileMatches.length} 个`);
      }
      if (branchMatches.length > 0) metaParts.push(`${branchMatches.length} 个分支`);
      if (tagMatches.length > 0) metaParts.push(`${tagMatches.length} 个标签`);
      if (commitMatches.length > 0) metaParts.push(`${commitMatches.length} 个提交`);
    }
    if (repoLoading) metaParts.push('正在加载分支与提交');
  }

  const searching = query.trim().length > 0;
  const hasList = rows.length > 0;
  const showInitialLoading = filesOnly
    ? Boolean(currentRepo) && repoLoading && !activeRepoData
    : loading && entries.length === 0;
  const showLoadErrorBlock = !filesOnly && Boolean(loadError) && entries.length === 0;
  const showFilesNoRepo = filesOnly && !currentRepo;
  const showEmptyBlock = !filesOnly && !loading && !loadError && entries.length === 0 && rows.length === 0 && !repoLoading;
  const showNoMatchBlock = !showInitialLoading && !showEmptyBlock && !showFilesNoRepo && rows.length === 0 && (
    filesOnly ? Boolean(activeRepoData) : (!loading && !loadError && entries.length > 0)
  );

  const footer = (
    <div className="qsw-foot">
      <span className="qsw-foot__group"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
      <span className="qsw-foot__group"><kbd>Enter</kbd> 打开 / 执行</span>
      <span className="qsw-foot__group"><kbd>Esc</kbd> 关闭</span>
      <span className="qsw-foot__group qsw-foot__group--end"><kbd>Tab</kbd> 切换按钮</span>
    </div>
  );

  const renderSimpleRow = (
    row: PaletteRow,
    index: number,
    key: string,
    icon: ReactNode,
    name: string,
    hint: string | undefined,
    ariaLabel: string,
    header: ReactNode,
    badge?: ReactNode,
  ) => (
    <Fragment key={key}>
      {header}
      <div
        id={optionId(index)}
        role="option"
        aria-selected={index === active}
        aria-label={ariaLabel}
        className={'qsw-row qsw-row--command' + (index === active ? ' is-active' : '')}
        onMouseMove={() => {
          if (!openingRef.current && !runningActionRef.current && active !== index) setActiveIndex(index);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (!openingRef.current && !runningActionRef.current) activateRow(row, index);
        }}
      >
        <span className="qsw-row__icon" aria-hidden="true">{icon}</span>
        <span className="qsw-row__main">
          <span className="qsw-row__title">
            <span className="qsw-row__name" title={name}>{name}</span>
            {badge}
          </span>
          {hint ? <span className="qsw-row__path" title={hint}>{hint}</span> : null}
        </span>
        <span className="qsw-row__state">
          <ChevronRight size={14} className="qsw-row__chev" aria-hidden="true" />
        </span>
      </div>
    </Fragment>
  );

  return (
    <>
      <Modal
        title={filesOnly ? '查找文件' : '命令面板'}
        icon={filesOnly
          ? <FileText size={16} aria-hidden="true" />
          : <FolderGit2 size={16} aria-hidden="true" />}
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
            aria-label={filesOnly ? '查找文件' : '搜索项目、视图或动作'}
            aria-expanded={true}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            placeholder={filesOnly ? '查找文件…' : '搜索项目、视图或动作…'}
            value={query}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          {(loading || repoLoading) && <Loader2 size={14} className="qsw-spin qsw__spinner" aria-hidden="true" />}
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

        {(metaParts.length > 0 || loading || repoLoading) && (
          <div className="qsw__meta" aria-live="polite">
            {metaParts.length > 0
              ? metaParts.join(' · ')
              : filesOnly ? '正在读取仓库文件…' : '正在读取本地仓库…'}
          </div>
        )}

        {!filesOnly && loadError && entries.length > 0 && (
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

        {!filesOnly && openError && (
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

          {showFilesNoRepo && (
            <div className="qsw-state">
              <span className="qsw-state__icon"><FileText size={17} aria-hidden="true" /></span>
              <div className="qsw-state__title">还没有打开项目</div>
              <div className="qsw-state__text">先打开一个项目，再用 Ctrl+P 查找文件。</div>
            </div>
          )}

          {showNoMatchBlock && (
            <div className="qsw-state">
              <span className="qsw-state__icon">
                {filesOnly ? <FileText size={17} aria-hidden="true" /> : <Search size={17} aria-hidden="true" />}
              </span>
              <div className="qsw-state__title">
                {filesOnly ? (searching ? '没有匹配的文件' : '没有可查找的文件') : '没有匹配的项目'}
              </div>
              <div className="qsw-state__text">
                {filesOnly
                  ? (searching ? `没有找到包含「${query.trim()}」的文件。` : '当前项目暂无可列出的文件。')
                  : (searching ? `没有找到包含「${query.trim()}」的项目名或路径。` : '换个关键词试试。')}
              </div>
              {searching && (
                <button type="button" className="qsw-btn" onClick={resetSearch}>清空搜索</button>
              )}
            </div>
          )}

          <div
            id={LISTBOX_ID}
            role="listbox"
            aria-label={filesOnly ? '文件' : '项目、视图与动作'}
            aria-busy={loading || repoLoading || Boolean(openingPath) || Boolean(runningAction) || undefined}
            className={'qsw__list' + (openingPath || runningAction ? ' is-busy' : '') + (!hasList ? ' is-empty' : '')}
          >
            {rows.map((row, index) => {
              const header = index === 0 || rows[index - 1].kind !== row.kind ? (
                <div className="qsw__section" role="presentation">
                  {row.kind === 'repo' ? '项目'
                    : row.kind === 'file' ? '文件'
                    : row.kind === 'branch' ? '分支'
                    : row.kind === 'tag' ? '标签'
                    : row.kind === 'commit' ? '提交'
                    : row.kind === 'command' ? '命令'
                    : row.kind === 'view' ? '视图'
                    : '动作'}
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

              if (row.kind === 'file') {
                const dirLabel = row.dir || '仓库根目录';
                return renderSimpleRow(
                  row,
                  index,
                  'file:' + row.path,
                  <FileText size={15} />,
                  row.name,
                  dirLabel,
                  `${row.path}，位于 ${dirLabel}`,
                  header,
                );
              }

              if (row.kind === 'branch') {
                const b = row.branch;
                const hint = [
                  b.current ? '当前' : '',
                  b.upstream ? '上游 ' + b.upstream : '',
                  !b.current && !b.upstream ? (b.shortSha || '') : '',
                ].filter(Boolean).join(' · ') || '本地分支';
                return renderSimpleRow(
                  row,
                  index,
                  'branch:' + b.name,
                  <GitBranch size={15} />,
                  b.name,
                  hint,
                  `分支 ${b.name}，${hint}`,
                  header,
                  b.current ? <span className="qsw-row__badge qsw-row__badge--current">当前</span> : undefined,
                );
              }

              if (row.kind === 'tag') {
                const t = row.tag;
                const hint = t.message || t.subject || (t.annotated ? '附注标签' : '轻量标签');
                return renderSimpleRow(
                  row,
                  index,
                  'tag:' + t.name,
                  <Tag size={15} />,
                  t.name,
                  hint,
                  `标签 ${t.name}`,
                  header,
                );
              }

              if (row.kind === 'commit') {
                const c = row.commit;
                const hint = [c.shortSha, c.author?.name || '未知作者', relTime(c.date)].filter(Boolean).join(' · ');
                return renderSimpleRow(
                  row,
                  index,
                  'commit:' + c.sha,
                  <GitCommitHorizontal size={15} />,
                  c.subject || c.shortSha,
                  hint,
                  `提交 ${c.shortSha} ${c.subject || ''}`.trim(),
                  header,
                );
              }

              if (row.kind === 'command') {
                const CmdIcon = row.command.icon;
                return renderSimpleRow(
                  row,
                  index,
                  'command:' + row.command.id,
                  <CmdIcon size={15} />,
                  row.command.label,
                  row.command.hint,
                  row.command.label,
                  header,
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
                        {row.item.hint ? <span className="qsw-row__path">{row.item.hint}</span> : null}
                      </span>
                      <span className="qsw-row__state">
                        <ChevronRight size={14} className="qsw-row__chev" aria-hidden="true" />
                      </span>
                    </div>
                  </Fragment>
                );
              }

              const isRunning = runningAction === row.action.id;
              const isDisabled = runningAction !== null && !isRunning;
              const Icon = Play;
              return (
                <Fragment key={'action:' + row.action.id}>
                  {header}
                  <div
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    aria-disabled={isDisabled || undefined}
                    aria-label={row.action.title}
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
                        {row.paramsNote && <span className="qsw-row__badge">需参数</span>}
                      </span>
                      {row.paramsNote ? <span className="qsw-row__path">{row.paramsNote}</span> : null}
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
      {paramsAction && currentRepo && (
        <ActionParamsModal
          key={paramsAction.id}
          action={paramsAction}
          repo={currentRepo}
          onClose={() => setParamsAction(null)}
          onDone={handleParamsDone}
        />
      )}
    </>
  );
}

export default QuickSwitcher;
