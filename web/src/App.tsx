import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GitBranch, GitCommitHorizontal, GitMerge, Cloud, Tags, Archive, Wrench, ScrollText, RefreshCw,
  Sun, Moon, FolderGit2, ChevronDown, PenLine, AlertTriangle, FlaskConical, FolderOpen, Menu as MenuIcon,
  Sparkles, Activity, Undo2, Settings, ArrowDownToLine,
  GitCompareArrows,
} from 'lucide-react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import { api, errorText, errorDetail } from './api';
import { ToastProvider, useToast } from './components/Toast';
import { ConfirmProvider } from './components/Confirm';
import { Collapse, Spinner } from './components/ui';
import { RepoModal } from './components/RepoModal';
import { QuickSwitcher } from './components/QuickSwitcher';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FileEditorModal } from './components/FileEditorModal';
import { SettingsHost } from './components/SettingsModal';
import { ShortcutsHost } from './components/ShortcutsModal';
import { relTime } from './lib/format';
import { withViewTransition } from './lib/motion';
import { queryClient } from './lib/query';
import { formatHash, parseHash, readLocationRoute, type AppRoute } from './lib/route';
import { getSettings, onSettingsChange, openSettings, type AppSettings } from './lib/settings';
import type { ViewKey } from './view-types';
import Welcome from './views/Welcome';
import { SimpleWelcome } from './views/simple/SimpleWelcome';
import { SimpleApp } from './views/simple/SimpleApp';

// 专业模式的重视图按需加载，减小首屏（默认极简模式）包体。
const WorkingView = lazy(() => import('./views/WorkingView'));
const HistoryView = lazy(() => import('./views/HistoryView'));
const BranchesView = lazy(() => import('./views/BranchesView'));
const RemotesView = lazy(() => import('./views/RemotesView'));
const TagsView = lazy(() => import('./views/TagsView'));
const StashView = lazy(() => import('./views/StashView'));
const ConflictsView = lazy(() => import('./views/ConflictsView'));
const ToolsView = lazy(() => import('./views/ToolsView'));
const JournalView = lazy(() => import('./views/JournalView'));
const InsightsView = lazy(() => import('./views/InsightsView').then((m) => ({ default: m.InsightsView })));
const ProjectCompareView = lazy(() => import('./views/ProjectCompareView').then((m) => ({ default: m.ProjectCompareView })));
const ComparePanel = lazy(() => import('./components/ComparePanel').then((m) => ({ default: m.ComparePanel })));

const VIEW_META: Record<ViewKey, { title: string }> = {
  working: { title: '工作台' },
  history: { title: '提交历史' },
  insights: { title: '项目数据' },
  'project-compare': { title: '项目对比' },
  branches: { title: '分支' },
  remotes: { title: '远程仓库' },
  tags: { title: '标签' },
  stash: { title: '储藏' },
  conflicts: { title: '冲突解决' },
  tools: { title: '高级工具' },
  journal: { title: '操作日志' },
};

const FILL_VIEWS: ViewKey[] = ['working', 'history', 'conflicts', 'tools', 'journal'];

function getInitialTheme(): 'dark' | 'light' {
  try {
    const t = localStorage.getItem('gitatlas.theme');
    if (t === 'light' || t === 'dark') return t;
  } catch { /* ignore */ }
  return 'dark';
}

function getInitialMode(): 'simple' | 'pro' {
  try {
    if (localStorage.getItem('gitatlas.mode') === 'pro') return 'pro';
  } catch { /* ignore */ }
  // 默认进入极简模式；专业模式是可选入口，并记住上次选择。
  return 'simple';
}

function Shell() {
  const toast = useToast();
  // Hash route is read once for boot; state mutations sync back via history.pushState/replaceState.
  const bootRouteRef = useRef<AppRoute | null | undefined>(undefined);
  if (bootRouteRef.current === undefined) bootRouteRef.current = readLocationRoute();
  const bootRoute = bootRouteRef.current ?? null;
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [repo, setRepo] = useState<string | null>(null);
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [view, setView] = useState<ViewKey>(() => bootRoute?.view ?? 'history');
  const [routeQuery, setRouteQuery] = useState<{ ref: string | null; path: string | null }>(() => ({
    ref: bootRoute?.ref ?? null,
    path: bootRoute?.path ?? null,
  }));
  const [revision, setRevision] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherOpenRef = useRef(false);
  switcherOpenRef.current = switcherOpen;
  const [switcherFocus, setSwitcherFocus] = useState<'all' | 'files'>('all');
  const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mode, setMode] = useState<'simple' | 'pro'>(() => bootRoute?.mode ?? getInitialMode());
  // 刚从 GitHub 导入完成时，打开项目后直接进入「项目数据」页（传一次即清空）。
  const [insightsFor, setInsightsFor] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => getSettings());
  const [fileEditor, setFileEditor] = useState<{ repo: string; path: string | null } | null>(null);
  const [compare, setCompare] = useState<{ repo: string; base: string; head: string; mode: 'branch' | 'commit' } | null>(null);
  const [undoing, setUndoing] = useState(false);
  const autoFetchingRef = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const viewRef = useRef(view);
  viewRef.current = view;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const repoRef = useRef<string | null>(null);
  repoRef.current = repo;
  // 最近一次应用过的快照指纹 / 上一次是否已有冲突（用于轮询去重与冲突自动跳转）。
  const lastSnapRevRef = useRef<string | null>(null);
  const prevConflictRef = useRef(false);
  // openRepo / 手动刷新已经拿到最新快照时，跳过 effect 因 repo/revision 变化而发起的重复 snapshot 请求。
  const skipSnapEffectRef = useRef(false);
  // 最近一次拿到快照的时间：页面加载后的 focus/visibility 事件可能立刻触发轮询，短窗口内不重复拉取。
  const lastSnapAtRef = useRef(0);
  // Hash already applied to state; popstate/hashchange ignores echoes and non-route anchors (#main-content).
  const lastHashRef = useRef<string>(typeof window !== 'undefined' ? window.location.hash : '');
  const firstUrlSyncRef = useRef(true);
  const bootingRef = useRef(booting);
  bootingRef.current = booting;
  const bootErrorRef = useRef(bootError);
  bootErrorRef.current = bootError;

  /** Adopt an opened repository into state exactly once (boot, switcher, modal, popstate). */
  const adoptRepo = useCallback((
    res: { repo: RepoInfo; status?: WorktreeStatus | null },
    targetMode: 'simple' | 'pro',
    targetView: ViewKey | null,
    opts?: { keepQuery?: boolean },
  ) => {
    const next = res.repo;
    const prevRepo = repoRef.current;
    if (prevRepo && prevRepo !== next.path) queryClient.clear(prevRepo);
    try { localStorage.setItem('gitatlas.repo', next.path); } catch { /* ignore */ }
    const conflicted = (res.status?.counts.conflicted ?? 0) > 0;
    repoRef.current = next.path;
    lastSnapRevRef.current = res.status?.revision ?? null;
    prevConflictRef.current = conflicted;
    skipSnapEffectRef.current = Boolean(res.status);
    lastSnapAtRef.current = Date.now();
    setInsightsFor(targetView === 'insights' ? next.path : null);
    setRepo(next.path);
    setInfo(res.status?.repo ?? next);
    setStatus(res.status ?? null);
    setRevision((v) => v + 1);
    setModalOpen(false);
    setDrawerOpen(false);
    if (!opts?.keepQuery) setRouteQuery((q) => (q.ref === null && q.path === null ? q : { ref: null, path: null }));
    setView(targetView ?? (targetMode === 'pro' && conflicted ? 'conflicts' : 'history'));
  }, []);

  // Sync mode/repo/view/ref/path back to the hash. First sync after boot replaces the stale route;
  // later state changes push one history entry. No-ops when the hash already matches, so no loops.
  useEffect(() => {
    if (booting || bootError) return;
    const effectiveView: ViewKey | null = !repo ? null : mode === 'pro' ? view : view === 'insights' || view === 'project-compare' ? view : null;
    const keepHistoryQuery = Boolean(repo) && mode === 'pro' && view === 'history';
    const route: AppRoute = {
      mode,
      repo,
      view: effectiveView,
      ref: keepHistoryQuery ? routeQuery.ref : null,
      path: keepHistoryQuery ? routeQuery.path : null,
    };
    const hash = formatHash(route);
    if (hash === window.location.hash) {
      lastHashRef.current = hash;
      firstUrlSyncRef.current = false;
      return;
    }
    try {
      if (firstUrlSyncRef.current) window.history.replaceState(null, '', hash);
      else window.history.pushState(null, '', hash);
    } catch { /* ignore */ }
    lastHashRef.current = hash;
    firstUrlSyncRef.current = false;
  }, [mode, repo, view, routeQuery, booting, bootError]);

  // Browser back/forward (or manual hash edit): restore route state, opening a different repo on demand.
  useEffect(() => {
    const applyLocation = () => {
      const hash = window.location.hash;
      if (hash === lastHashRef.current) return;
      const route = parseHash(hash);
      if (!route) return; // plain anchor (e.g. #main-content) never touches app state
      lastHashRef.current = hash;
      setMode(route.mode);
      setView(route.view ?? 'history');
      setRouteQuery({ ref: route.ref, path: route.path });
      const target = route.repo;
      const current = repoRef.current;
      if (target && target !== current) {
        void (async () => {
          try {
            const res = await api.openRepo(target);
            if (lastHashRef.current !== hash) return;
            adoptRepo(res, route.mode, route.view, { keepQuery: true });
          } catch (e) {
            if (lastHashRef.current !== hash) return;
            toast.error('打开仓库失败', errorDetail(e) || errorText(e));
            // Stale repo in the URL: canonicalise to a repo-less route so the welcome screen is reachable.
            const fallback = formatHash({ mode: route.mode, repo: null, view: null, ref: null, path: null });
            try { window.history.replaceState(null, '', fallback); } catch { /* ignore */ }
            lastHashRef.current = fallback;
            const prev = repoRef.current;
            if (prev) queryClient.clear(prev);
            repoRef.current = null;
            setRepo(null);
            setInfo(null);
            setStatus(null);
            setRouteQuery({ ref: null, path: null });
          }
        })();
      } else if (!target && current) {
        queryClient.clear(current);
        repoRef.current = null;
        setRepo(null);
        setInfo(null);
        setStatus(null);
        setRouteQuery({ ref: null, path: null });
      }
    };
    window.addEventListener('popstate', applyLocation);
    window.addEventListener('hashchange', applyLocation);
    return () => {
      window.removeEventListener('popstate', applyLocation);
      window.removeEventListener('hashchange', applyLocation);
    };
  }, [adoptRepo, toast]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('gitatlas.theme', theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-mode', mode);
    try { localStorage.setItem('gitatlas.mode', mode); } catch { /* ignore */ }
  }, [mode]);

  // 设置弹窗里改外观/模式时派发的事件：同步 App 状态，由上面的 effect 统一写入 localStorage 与 data-*。
  useEffect(() => {
    const onTheme = (e: Event) => {
      const next = (e as CustomEvent<{ theme?: unknown }>).detail?.theme;
      if (next === 'dark' || next === 'light') setTheme(next);
    };
    const onSetMode = (e: Event) => {
      const next = (e as CustomEvent<{ mode?: unknown }>).detail?.mode;
      if (next === 'simple' || next === 'pro') setMode(next);
    };
    window.addEventListener('gitatlas:theme', onTheme);
    window.addEventListener('gitatlas:set-mode', onSetMode);
    return () => {
      window.removeEventListener('gitatlas:theme', onTheme);
      window.removeEventListener('gitatlas:set-mode', onSetMode);
    };
  }, []);

  // 设置变更（通用 tab 的自动检查、欢迎页状态）实时同步到壳层。
  useEffect(() => onSettingsChange((next) => setSettings(next)), []);

  // 离开专业模式时关掉仅属于专业模式的浮层；重新进入时不恢复旧弹窗。
  useEffect(() => {
    if (mode !== 'pro') { setFileEditor(null); setCompare(null); }
  }, [mode]);

  // 全局“打开文件 / 版本比较”事件：仅专业模式接管；极简模式由 SimpleApp 自行处理。
  useEffect(() => {
    const onOpenFile = (e: Event) => {
      if (modeRef.current !== 'pro' || !repoRef.current) return;
      const detail = (e as CustomEvent<{ path?: unknown }>).detail;
      if (!detail || typeof detail !== 'object') return;
      const path = typeof detail.path === 'string' && detail.path.trim() ? detail.path : null;
      setFileEditor({ repo: repoRef.current, path });
    };
    const onCompare = (e: Event) => {
      if (modeRef.current !== 'pro' || !repoRef.current) return;
      const detail = (e as CustomEvent<{ repo?: unknown; base?: unknown; head?: unknown; mode?: unknown }>).detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.repo !== repoRef.current) return;
      if (typeof detail.base !== 'string' || !detail.base || typeof detail.head !== 'string' || !detail.head) return;
      const nextMode: 'branch' | 'commit' = detail.mode === 'commit' ? 'commit' : 'branch';
      setCompare({ repo: detail.repo, base: detail.base, head: detail.head, mode: nextMode });
    };
    window.addEventListener('gitatlas:open-file', onOpenFile);
    window.addEventListener('gitatlas:compare', onCompare);
    return () => {
      window.removeEventListener('gitatlas:open-file', onOpenFile);
      window.removeEventListener('gitatlas:compare', onCompare);
    };
  }, []);

  // 全局快捷切换：Ctrl/Cmd+K，或 SimpleApp 顶栏按钮/菜单派发的 window 事件。
  // 已有真实对话框时不叠加（退出动画的 ghost 带 aria-hidden，不算）。
  useEffect(() => {
    const hasOpenDialog = () => Boolean(document.querySelector('.modal-overlay:not([aria-hidden="true"])'));
    const requestOpen = (focus: 'all' | 'files' = 'all') => {
      if (hasOpenDialog()) return;
      setSwitcherFocus(focus);
      setSwitcherOpen(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'k' && key !== 'p') return;
      if (e.isComposing || e.keyCode === 229) return;
      if (hasOpenDialog()) {
        // 已打开真实对话框时不叠加；若是切换器自己，重复按快捷键只把焦点放回搜索框。
        e.preventDefault();
        if (switcherOpenRef.current) {
          if (key === 'p') { setSwitcherFocus('files'); return; }
          setSwitcherFocus('all');
          const input = document.getElementById('qsw-search');
          if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
        }
        return;
      }
      e.preventDefault();
      setSwitcherFocus(key === 'p' ? 'files' : 'all');
      setSwitcherOpen(true);
    };
    const onOpenEvent = () => requestOpen('all');
    window.addEventListener('keydown', onKey);
    window.addEventListener('gitatlas:open-switcher', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('gitatlas:open-switcher', onOpenEvent);
    };
  }, []);

  // Boot: health check + restore repo (hash route first, then localStorage fallback).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await api.health();
      } catch (e) {
        if (!cancelled) { setBootError(errorDetail(e) || errorText(e) || '无法连接 GitAtlas 服务'); setBooting(false); }
        return;
      }
      let last: string | null = null;
      try { last = localStorage.getItem('gitatlas.repo'); } catch { /* ignore */ }
      const route = bootRouteRef.current ?? null;
      const routeMode = route?.mode ?? modeRef.current;
      const routeRepo = route?.repo ?? null;
      let opened = false;
      if (routeRepo) {
        try {
          const res = await api.openRepo(routeRepo);
          if (!cancelled) adoptRepo(res, routeMode, route?.view ?? null, { keepQuery: true });
          opened = true;
        } catch {
          // Stale repo in the hash: fall through to last-known repo, then welcome; URL sync replaces the route.
          if (!cancelled) setRouteQuery({ ref: null, path: null });
        }
      }
      if (!opened && last && last !== routeRepo) {
        try {
          const res = await api.openRepo(last);
          if (!cancelled) adoptRepo(res, routeMode, route?.view ?? null);
          opened = true;
        } catch {
          try { localStorage.removeItem('gitatlas.repo'); } catch { /* ignore */ }
        }
      } else if (!opened && last && last === routeRepo) {
        try { localStorage.removeItem('gitatlas.repo'); } catch { /* ignore */ }
      }
      if (!cancelled) setBooting(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Close the mobile drawer with Escape.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  /** 应用一次快照：仅当内容指纹变化时更新 info/status；冲突从无到有时自动跳到冲突解决页。 */
  const applySnapshot = useCallback((r: string, snap: WorktreeStatus, bumpViews: boolean) => {
    if (repoRef.current !== r) return false;
    lastSnapAtRef.current = Date.now();
    const nextRev = snap.revision ?? null;
    const prevRev = lastSnapRevRef.current;
    const changed = prevRev === null || nextRev === null || nextRev !== prevRev;
    const prevConf = prevConflictRef.current;
    const hasConf = snap.counts.conflicted > 0;
    prevConflictRef.current = hasConf;
    if (changed) {
      lastSnapRevRef.current = nextRev;
      setInfo(snap.repo);
      setStatus(snap);
    }
    if (!prevConf && hasConf && modeRef.current === 'pro') {
      withViewTransition('view', () => {
        contentRef.current?.scrollTo(0, 0);
        setView((v) => (v === 'conflicts' ? v : 'conflicts'));
      });
    }
    if (bumpViews && changed) setRevision((v) => v + 1);
    return changed;
  }, []);

  const loadSnapshot = useCallback(async (r: string, fresh: boolean, bumpViews: boolean, silent: boolean) => {
    try {
      const snap = await api.snapshot(r, fresh);
      if (repoRef.current !== r) return false;
      return applySnapshot(r, snap, bumpViews);
    } catch (e) {
      if (repoRef.current === r && !silent) {
        toast.error('读取仓库状态失败', errorDetail(e) || errorText(e));
      }
      return false;
    }
  }, [toast, applySnapshot]);

  // 仓库切换或视图调用 refresh()（revision +1）后重新取快照；写操作已 bump 版本号，不会命中旧缓存。
  useEffect(() => {
    if (!repo) { setInfo(null); setStatus(null); return; }
    if (skipSnapEffectRef.current) { skipSnapEffectRef.current = false; return; }
    // refresh() 来自视图的显式刷新（含 fetch/pull 之后的同步状态更新），必须绕过快照 TTL；
    // 否则刚 fetch 到的 ahead/behind 会被旧缓存盖住，界面继续显示过时状态。
    void loadSnapshot(repo, true, false, true);
  }, [repo, revision, loadSnapshot]);

  // 轮询 / 聚焦时拉快照：指纹变化才 bump revision 让视图重载，未变化时不触发渲染。
  useEffect(() => {
    if (!repo) return;
    const tick = () => {
      // 刚完成启动/刷新/轮询的 1.2s 内忽略 focus/visibility 的重复触发，避免首屏刚加载完又拉一次 status。
      if (Date.now() - lastSnapAtRef.current < 1200) return;
      if (document.visibilityState === 'visible') void loadSnapshot(repo, false, true, true);
    };
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    // SSE 仓库事件：文件/引用变化（含外部 git 操作）推送后立即拉快照。
    // SSE 在线时不做周期轮询（空闲 0 次 git 进程）；连接断开/尚未连上时回退 12s 轮询，EventSource 会自动重连。
    let pollId: number | null = null;
    const startPoll = () => { if (pollId === null) pollId = window.setInterval(tick, 12000); };
    const stopPoll = () => { if (pollId !== null) { window.clearInterval(pollId); pollId = null; } };
    startPoll();
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/events?repo=${encodeURIComponent(repo)}`);
      es.onopen = () => stopPoll();
      es.onerror = () => startPoll();
      es.addEventListener('change', () => {
        if (document.visibilityState === 'visible') void loadSnapshot(repo, false, true, true);
      });
    } catch { es = null; }
    return () => {
      stopPoll();
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
      es?.close();
    };
  }, [repo, loadSnapshot]);

  const refresh = useCallback(() => {
    setRevision((v) => v + 1);
  }, []);

  // 自动检查远端更新：有远端且开启 autoFetch 时静默 fetch；页面不可见或已有操作进行中则跳过。
  useEffect(() => {
    const r = repo;
    const remotesCount = info?.remotes.length ?? 0;
    if (!r || remotesCount === 0 || !settings.autoFetch || info?.operation) return;
    let cancelled = false;
    const run = async () => {
      if (cancelled || autoFetchingRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (repoRef.current !== r) return;
      autoFetchingRef.current = true;
      try {
        await api.fetchRemote(r, undefined, false);
        if (!cancelled && repoRef.current === r) refresh();
      } catch { /* 静默失败：自动检查不弹 toast */ }
      finally { autoFetchingRef.current = false; }
    };
    const initial = window.setTimeout(() => { void run(); }, 10_000);
    const timer = window.setInterval(() => { void run(); }, Math.max(1, settings.fetchMinutes) * 60_000);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [repo, settings.autoFetch, settings.fetchMinutes, info?.operation, info?.remotes.length, refresh]);

  // 撤销最近一次可撤销操作（oplog 逆向执行）。
  const handleUndo = useCallback(async () => {
    const r = repoRef.current;
    if (!r || undoing) return;
    setUndoing(true);
    try {
      await api.undoLast(r);
      toast.success('已撤销上一步');
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setUndoing(false);
    }
  }, [undoing, toast, refresh]);

  const handleActionDone = useCallback((action: { title: string }) => {
    toast.success('已执行：' + action.title);
    refresh();
  }, [toast, refresh]);

  const updateHistoryRoute = useCallback((q: { ref: string | null; path: string | null }) => {
    setRouteQuery((prev) => (prev.ref === q.ref && prev.path === q.path ? prev : q));
  }, []);

  const manualRefresh = async () => {
    const r = repoRef.current;
    if (refreshing || !r) return;
    setRefreshing(true);
    setRefreshTick((v) => v + 1);
    const changed = await loadSnapshot(r, true, false, false);
    // 仅内容有变化时才让视图重载；无变化时只刷一次状态，不产生额外 git 调用与列表闪烁。
    if (repoRef.current === r && changed) {
      skipSnapEffectRef.current = true;
      setRevision((v) => v + 1);
    }
    window.setTimeout(() => setRefreshing(false), 560);
  };

  const openRepo = useCallback((next: RepoInfo, nextStatus?: WorktreeStatus | null, opts?: { insights?: boolean }) => {
    const keepCompare = modeRef.current === 'simple' && viewRef.current === 'project-compare' && !(nextStatus?.counts.conflicted ?? 0);
    const targetView: ViewKey | null = opts?.insights ? 'insights' : keepCompare ? 'project-compare' : null;
    withViewTransition('view', () => {
      contentRef.current?.scrollTo(0, 0);
      // 带着未解决冲突的仓库直接落到冲突解决页；GitHub 导入完成落到项目数据；其余落到提交历史。
      adoptRepo({ repo: next, status: nextStatus ?? null }, modeRef.current, targetView);
    });
  }, [adoptRepo]);

  const closeSwitcher = useCallback(() => setSwitcherOpen(false), []);

  // 切换器复用普通打开路径：repo/info/status、gitatlas.repo、视图重置与 simple 整树重挂完全一致。
  // 从 bootError 屏幕重新连通后成功打开时清掉启动错误，避免关掉弹窗又回到错误页。
  const openFromSwitcher = useCallback((next: RepoInfo, nextStatus?: WorktreeStatus | null) => {
    setBootError(null);
    openRepo(next, nextStatus);
  }, [openRepo]);

  const enterPro = useCallback((target?: ViewKey) => {
    setDrawerOpen(false);
    setMode('pro');
    if (target) {
      if (target !== 'history') setRouteQuery((q) => (q.ref === null && q.path === null ? q : { ref: null, path: null }));
      setView(target);
    }
  }, []);

  const enterSimple = useCallback(() => {
    setDrawerOpen(false);
    setMode('simple');
  }, []);

  const navigate = useCallback((v: ViewKey) => {
    setDrawerOpen(false);
    if (v === view) return;
    if (view === 'history' && v !== 'history') {
      setRouteQuery((q) => (q.ref === null && q.path === null ? q : { ref: null, path: null }));
    }
    withViewTransition('view', () => {
      contentRef.current?.scrollTo(0, 0);
      setView(v);
    });
  }, [view]);

  // Command palette view jumps: in simple mode only 工作台 / 项目数据 are addressable tabs.
  const navigateFromPalette = useCallback((v: ViewKey) => {
    if (modeRef.current === 'simple') {
      setView(v === 'insights' || v === 'project-compare' ? v : 'working');
      return;
    }
    navigate(v);
  }, [navigate]);

  const goConflicts = () => navigate('conflicts');

  // Theme switches are applied in one frame; only the icon makes a small swap move. A full-page
  // View Transition cross-fade was measured at 70-97ms per snapshot on a 144Hz display, so we
  // deliberately keep this state change instant instead of animating the whole page.
  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const navItems = useMemo(() => {
    const counts = status?.counts;
    const dirty = counts ? counts.staged + counts.unstaged + counts.untracked : 0;
    const conflicted = counts ? counts.conflicted : 0;
    return [
      { group: '工作区', items: [
        { key: 'working' as ViewKey, label: '工作台', icon: <PenLine size={15} />, badge: conflicted > 0 ? { text: String(conflicted), cls: 'nav-item__badge--warn' } : dirty > 0 ? { text: String(dirty), cls: '' } : null },
        { key: 'history' as ViewKey, label: '提交历史', icon: <GitCommitHorizontal size={15} />, badge: null },
        { key: 'insights' as ViewKey, label: '项目数据', icon: <Activity size={15} />, badge: null },
        { key: 'project-compare' as ViewKey, label: '项目对比', icon: <GitCompareArrows size={15} />, badge: null },
        { key: 'branches' as ViewKey, label: '分支', icon: <GitBranch size={15} />, badge: info && info.branchCount > 0 ? { text: String(info.branchCount), cls: '' } : null },
        { key: 'remotes' as ViewKey, label: '远程', icon: <Cloud size={15} />, badge: info && (info.ahead > 0 || info.behind > 0) ? { text: (info.ahead > 0 ? '↑' + info.ahead + ' ' : '') + (info.behind > 0 ? '↓' + info.behind : ''), cls: 'nav-item__badge--info' } : null },
        { key: 'tags' as ViewKey, label: '标签', icon: <Tags size={15} />, badge: info && info.tagCount > 0 ? { text: String(info.tagCount), cls: '' } : null },
        { key: 'stash' as ViewKey, label: '储藏', icon: <Archive size={15} />, badge: info && info.stashCount > 0 ? { text: String(info.stashCount), cls: '' } : null },
      ] },
      { group: '操作与工具', items: [
        { key: 'conflicts' as ViewKey, label: '冲突解决', icon: <AlertTriangle size={15} />, badge: conflicted > 0 ? { text: String(conflicted), cls: 'nav-item__badge--warn' } : null },
        { key: 'tools' as ViewKey, label: '高级工具', icon: <Wrench size={15} />, badge: info?.bisectActive ? { text: 'bisect', cls: 'nav-item__badge--warn' } : null },
        { key: 'journal' as ViewKey, label: '操作日志', icon: <ScrollText size={15} />, badge: null },
      ] },
    ];
  }, [status, info]);

  // Keep the last active operation / bisect banner mounted while it collapses out.
  const lastOpRef = useRef<NonNullable<RepoInfo['operation']> | null>(null);
  if (info?.operation) lastOpRef.current = info.operation;
  const shownOp = info?.operation ?? lastOpRef.current;
  const lastBisectRef = useRef(false);
  if (info?.bisectActive) lastBisectRef.current = true;
  const bisectWasActive = lastBisectRef.current && !!info;

  const repoSwitcher = (
    <QuickSwitcher
      open={switcherOpen}
      focus={switcherFocus}
      currentRepo={repo}
      mode={mode}
      currentView={mode === 'pro' ? view : view === 'insights' || view === 'project-compare' ? view : 'working'}
      onClose={closeSwitcher}
      onOpened={openFromSwitcher}
      onNavigate={navigateFromPalette}
      onActionDone={handleActionDone}
    />
  );

  if (booting) {
    return (
      <div className="boot-screen">
        <div className="boot-logo">
          <svg width="40" height="40" viewBox="0 0 32 32" fill="none">
            <path d="M9 7v18M23 7v7a5 5 0 0 1-5 5h-4a5 5 0 0 0-5 5" stroke="var(--on-accent)" strokeWidth="2.4" strokeLinecap="round" />
            <circle cx="9" cy="7" r="3.4" fill="var(--on-accent)" /><circle cx="23" cy="7" r="3.4" fill="var(--on-accent)" />
            <circle cx="9" cy="25" r="3.4" fill="var(--on-accent)" /><circle cx="23" cy="19" r="3.4" fill="var(--on-accent)" />
          </svg>
        </div>
        <div className="boot-title">GitAtlas</div>
        <div className="boot-sub"><Spinner size={14} /> 正在连接本地 Git 服务…</div>
      </div>
    );
  }

  if (bootError) {
    return (
      <>
        <div className="boot-screen">
          <div className="boot-logo boot-logo--err"><AlertTriangle size={26} /></div>
          <div className="boot-title">无法连接 GitAtlas 服务</div>
          <div className="boot-sub">请确认本地服务已启动（默认 http://127.0.0.1:3210），然后刷新页面。</div>
          <div className="boot-error">{bootError}</div>
          <button type="button" className="btn btn--primary" onClick={() => window.location.reload()}><RefreshCw size={14} /> 重新加载</button>
        </div>
        <SettingsHost repo={repo} info={info} onRefresh={refresh} />
        <ShortcutsHost />
        {repoSwitcher}
      </>
    );
  }

  if (mode === 'simple') {
    if (!repo || !info) {
      return (
        <>
          <a className="skip-link" href="#main-content">跳到主要内容</a>
          <SimpleWelcome onOpened={openRepo} onEnterPro={() => enterPro('working')} />
          <SettingsHost repo={repo} info={info} onRefresh={refresh} />
          <ShortcutsHost />
          {repoSwitcher}
        </>
      );
    }
    return (
      <>
        <a className="skip-link" href="#sm-main">跳到主要内容</a>
        <SimpleApp
          key={repo}
          repo={repo}
          info={info}
          status={status}
          revision={revision}
          refresh={refresh}
          onOpenRepo={openRepo}
          onEnterPro={enterPro}
          initialInsights={insightsFor === repo}
          onInsightsConsumed={() => setInsightsFor(null)}
          insightsOpen={view === 'insights'}
          onInsightsChange={(open) => setView(open ? 'insights' : 'working')}
          projectCompareOpen={view === 'project-compare'}
          onProjectCompareChange={(open) => setView(open ? 'project-compare' : 'working')}
        />
        <SettingsHost repo={repo} info={info} onRefresh={refresh} />
        <ShortcutsHost />
        {repoSwitcher}
      </>
    );
  }

  const meta = VIEW_META[view];
  const branchLabel = info ? (info.detached ? 'HEAD 分离' : info.isEmpty ? '（尚无提交）' : info.branch || '（未知分支）') : '';
  const syncLabel = info && info.upstream ? info.upstream + (info.ahead > 0 ? '↑' + info.ahead : '') + (info.behind > 0 ? '↓' + info.behind : '') : '';

  return (
    <>
    <a className="skip-link" href="#main-content">跳到主要内容</a>
    <div className="app">
      <button
        type="button"
        className={'sidebar-scrim' + (drawerOpen ? ' is-open' : '')}
        aria-label="关闭导航"
        tabIndex={drawerOpen ? 0 : -1}
        onClick={() => setDrawerOpen(false)}
      />
      <aside id="app-sidebar" className={'sidebar' + (drawerOpen ? ' is-open' : '')} aria-label="侧边导航">
        <div className="brand">
          <svg className="brand__mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="ga-brand" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
                <stop stopColor="var(--accent-hi)" /><stop offset="1" stopColor="var(--accent-strong)" />
              </linearGradient>
            </defs>
            <rect width="32" height="32" rx="9" fill="url(#ga-brand)" />
            <path d="M10 8v16M22 8v6a5 5 0 0 1-5 5h-4a5 5 0 0 0-5 5" stroke="var(--on-accent)" strokeWidth="2.2" strokeLinecap="round" />
            <circle cx="10" cy="8" r="2.8" fill="var(--on-accent)" /><circle cx="22" cy="8" r="2.8" fill="var(--on-accent)" />
            <circle cx="10" cy="24" r="2.8" fill="var(--on-accent)" /><circle cx="22" cy="14" r="2.8" fill="var(--on-accent)" />
          </svg>
          <span className="brand__name">GitAtlas</span>
          <span className="brand__tag">BETA</span>
        </div>

        {repo && info ? (
          <button type="button" className="repo-switch" onClick={() => { setDrawerOpen(false); setModalOpen(true); }} title="切换仓库">
            <span className="repo-switch__icon"><FolderGit2 size={16} /></span>
            <span className="repo-switch__body">
              <span className="repo-switch__name">{info.name}</span>
              <span className="repo-switch__path">{info.path}</span>
            </span>
            <ChevronDown size={14} className="repo-switch__chev" />
          </button>
        ) : (
          <button type="button" className="repo-switch" onClick={() => setModalOpen(true)} title="打开仓库">
            <span className="repo-switch__icon"><FolderOpen size={16} /></span>
            <span className="repo-switch__body">
              <span className="repo-switch__name">选择一个仓库</span>
            </span>
            <ChevronDown size={14} className="repo-switch__chev" />
          </button>
        )}

        <nav className="nav" aria-label="主导航">
          {repo && navItems.map((g) => (
            <div key={g.group}>
              <div className="nav__label">{g.group}</div>
              {g.items.map((it) => (
                <button key={it.key} type="button" className={'nav-item' + (view === it.key ? ' is-active' : '')}
                  onClick={() => navigate(it.key)} aria-current={view === it.key ? 'page' : undefined}>
                  {it.icon}
                  <span>{it.label}</span>
                  {it.badge && <span key={it.badge.text} className={'nav-item__badge ' + it.badge.cls + ' num-pop'}>{it.badge.text}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar__foot">
          <button type="button" className="mode-return" onClick={enterSimple} title="切换到极简模式">
            <Sparkles size={13} /> 返回极简模式
          </button>
          <div className="side-foot-row side-foot-actions">
            <button
              type="button"
              className="btn btn--sm btn--ghost side-action"
              onClick={() => void handleUndo()}
              disabled={!repo || !status || undoing}
              title="撤销最近一次可撤销的操作"
              aria-label="撤销上一步"
            >
              <Undo2 size={13} className={undoing ? 'spin' : undefined} aria-hidden="true" /> 撤销上一步
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost side-action"
              onClick={() => openSettings()}
              title="设置"
              aria-label="打开设置"
            >
              <Settings size={13} aria-hidden="true" /> 设置
            </button>
          </div>
          {info && (
            <div className="user" title={info.user.name + ' <' + info.user.email + '>'}>
              <span className="user__avatar">{(info.user.name || info.user.email || '?').slice(0, 1).toUpperCase()}</span>
              <span style={{ minWidth: 0 }}>
                <div className="user__name">{info.user.name || '未配置用户名'}</div>
                <div className="user__email">{info.user.email || '未配置邮箱'}</div>
              </span>
            </div>
          )}
          <div className="side-foot-row">
            <button type="button" className="theme-toggle" onClick={toggleTheme} title="切换明暗主题">
              <span className="icon-swap" key={theme} aria-hidden="true">{theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}</span>
              {theme === 'dark' ? '浅色模式' : '深色模式'}
            </button>
            <span style={{ flex: 1 }} />
            {info && <span className="muted small mono" title="当前 HEAD">{info.headSha ? info.headSha.slice(0, 7) : '—'}</span>}
          </div>
        </div>
      </aside>

      <main className="main" id="main-content" tabIndex={-1}>
        {!repo || !info ? (
          <div className="content">
            <Welcome onOpened={openRepo} />
          </div>
        ) : (
          <>
            <header className="topbar">
              <button
                type="button"
                className="icon-btn topbar__menu"
                onClick={() => setDrawerOpen(true)}
                aria-label="打开导航"
                aria-controls="app-sidebar"
                aria-expanded={drawerOpen}
              >
                <MenuIcon size={17} />
              </button>
              <div className="topbar__title-wrap">
                <div className="topbar__heading" key={view}>
                  <div className="topbar__title">{meta.title}</div>
                </div>
              </div>
              <div className="topbar__spacer" />
              <div className="topbar__actions">
                {info.lastCommit && (
                  <span className="muted small topbar-last" title={info.lastCommit.subject}>
                    {relTime(info.lastCommit.date)} · {info.lastCommit.author}
                  </span>
                )}
                <span className="branch-chip" title={branchLabel}>
                  <GitBranch size={13} />
                  <span key={branchLabel} className="branch-chip__label">{branchLabel}</span>
                </span>
                {info.upstream && (
                  <span className="sync-pill" title={'跟踪 ' + info.upstream}>
                    <span key={syncLabel} className="sync-pill__text">
                      {info.upstream}
                      {info.ahead > 0 && <b className="num-pop">↑{info.ahead}</b>}
                      {info.behind > 0 && <b className="num-pop" style={{ color: 'var(--amber)' }}>↓{info.behind}</b>}
                      {info.ahead === 0 && info.behind === 0 && <span>已同步</span>}
                    </span>
                  </span>
                )}
                {info.behind > 0 && (
                  <button
                    type="button"
                    className="btn btn--sm topbar-download"
                    onClick={() => navigate('remotes')}
                    title={'远端有 ' + info.behind + ' 个新提交，去远程仓库下载'}
                    aria-label={'下载 ' + info.behind + ' 次更新'}
                  >
                    <ArrowDownToLine size={13} aria-hidden="true" /> 下载 {info.behind} 次
                  </button>
                )}
                <button type="button" className="icon-btn" title="刷新仓库状态" onClick={() => void manualRefresh()} aria-label="刷新">
                  <RefreshCw key={refreshTick} size={15} className={refreshing ? 'spin-once' : ''} />
                </button>
              </div>
            </header>

            <div className="banner-stack">
              <Collapse open={!!info.operation}>
                {shownOp && (
                  <div className="op-banner">
                    <GitMerge size={14} />
                    <span className="op-banner__text">
                      <b>{shownOp.label}</b>
                      {shownOp.detail ? '：' + shownOp.detail : ''}
                      {typeof shownOp.step === 'number' && typeof shownOp.total === 'number' && shownOp.total > 0 ? ' （' + shownOp.step + ' / ' + shownOp.total + '）' : ''}
                      {status && status.counts.conflicted > 0 ? ' · 还有 ' + status.counts.conflicted + ' 个冲突文件待解决' : ' · 可以继续、跳过或中止操作'}
                    </span>
                    <button type="button" className="btn btn--sm btn--primary" onClick={goConflicts}>处理冲突 / 继续操作</button>
                  </div>
                )}
              </Collapse>
              <Collapse open={!!info.bisectActive}>
                {bisectWasActive && (
                  <div className="op-banner op-banner--info">
                    <FlaskConical size={14} />
                    <span className="op-banner__text"><b>二分调试进行中</b>：当前检出到候选提交，可在「高级工具 → bisect」标记 good / bad / skip。</span>
                    <button type="button" className="btn btn--sm" onClick={() => navigate('tools')}>前往 bisect</button>
                  </div>
                )}
              </Collapse>
            </div>

            <div ref={contentRef} className={'content' + (FILL_VIEWS.includes(view) ? ' content--fill' : '')}>
              <ErrorBoundary resetKey={repo + ':' + view} onBack={() => navigate('history')}>
              <Suspense fallback={<div className="center-load"><Spinner /> 加载中…</div>}>
                {view === 'working' && <WorkingView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'history' && <HistoryView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} routeRef={routeQuery.ref} routePath={routeQuery.path} onRouteQuery={updateHistoryRoute} />}
                {view === 'insights' && <InsightsView key={repo} repo={repo} revision={revision} />}
                {view === 'project-compare' && <ProjectCompareView key={repo} repo={repo} info={info} dirty={status ? status.counts.staged + status.counts.unstaged + status.counts.untracked : 0} revision={revision} onOpenRemotes={() => navigate('remotes')} />}
                {view === 'branches' && <BranchesView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'remotes' && <RemotesView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'tags' && <TagsView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'stash' && <StashView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'conflicts' && <ConflictsView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'tools' && <ToolsView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
                {view === 'journal' && <JournalView key={repo} repo={repo} info={info} status={status} revision={revision} refresh={refresh} navigate={navigate} />}
              </Suspense>
              </ErrorBoundary>
            </div>
          </>
        )}
      </main>

      {modalOpen && (
        <RepoModal mode="open" onClose={() => setModalOpen(false)} onDone={openRepo} />
      )}
    </div>
    <SettingsHost repo={repo} info={info} onRefresh={refresh} />
    <ShortcutsHost />
    {repo && fileEditor && fileEditor.repo === repo && (
      <FileEditorModal
        key={fileEditor.path ?? '__new__'}
        repo={repo}
        path={fileEditor.path}
        onClose={() => setFileEditor(null)}
        onSaved={() => refresh()}
      />
    )}
    {compare && (
      <Suspense fallback={<div className="center-load"><Spinner /> 加载版本比较…</div>}>
        <ComparePanel
          repo={compare.repo}
          base={compare.base}
          head={compare.head}
          mode={compare.mode}
          onClose={() => setCompare(null)}
          onDone={() => refresh()}
        />
      </Suspense>
    )}
    {repoSwitcher}
    </>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <Shell />
      </ConfirmProvider>
    </ToastProvider>
  );
}
