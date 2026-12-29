import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GitBranch, GitCommitHorizontal, GitMerge, Cloud, Tags, Archive, Wrench, ScrollText, RefreshCw,
  Sun, Moon, FolderGit2, ChevronDown, PenLine, AlertTriangle, FlaskConical, FolderOpen, Menu as MenuIcon,
} from 'lucide-react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import { api, errorText, errorDetail } from './api';
import { ToastProvider, useToast } from './components/Toast';
import { ConfirmProvider } from './components/Confirm';
import { Collapse, Spinner } from './components/ui';
import { RepoModal } from './components/RepoModal';
import { basename, relTime } from './lib/format';
import { withViewTransition } from './lib/motion';
import type { ViewKey } from './view-types';
import WorkingView from './views/WorkingView';
import HistoryView from './views/HistoryView';
import BranchesView from './views/BranchesView';
import RemotesView from './views/RemotesView';
import TagsView from './views/TagsView';
import StashView from './views/StashView';
import ConflictsView from './views/ConflictsView';
import ToolsView from './views/ToolsView';
import JournalView from './views/JournalView';
import Welcome from './views/Welcome';

const VIEW_META: Record<ViewKey, { title: string; sub: string }> = {
  working: { title: '工作台', sub: '查看更改、暂存与提交' },
  history: { title: '提交历史', sub: '提交图、分支引用与逐文件差异' },
  branches: { title: '分支', sub: '创建、检出、合并、变基与清理分支' },
  remotes: { title: '远程仓库', sub: '同步状态、拉取、推送与远程地址' },
  tags: { title: '标签', sub: '轻量 / 附注标签的创建、推送与删除' },
  stash: { title: '储藏', sub: '临时保存并恢复未提交的更改' },
  conflicts: { title: '冲突解决', sub: '三方对照、合并结果编辑与操作续行' },
  tools: { title: '高级工具', sub: '交互式变基、工作树、子模块、bisect、clean 与 reflog' },
  journal: { title: '操作日志', sub: '所有 Git 命令的执行记录与输出' },
};

const FILL_VIEWS: ViewKey[] = ['working', 'history', 'conflicts', 'tools', 'journal'];

function getInitialTheme(): 'dark' | 'light' {
  try {
    const t = localStorage.getItem('gitatlas.theme');
    if (t === 'light' || t === 'dark') return t;
  } catch { /* ignore */ }
  return 'dark';
}

function Shell() {
  const toast = useToast();
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [repo, setRepo] = useState<string | null>(null);
  const [info, setInfo] = useState<RepoInfo | null>(null);
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [view, setView] = useState<ViewKey>('history');
  const [revision, setRevision] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(getInitialTheme);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const repoRef = useRef<string | null>(null);
  repoRef.current = repo;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('gitatlas.theme', theme); } catch { /* ignore */ }
  }, [theme]);

  // Boot: health check + restore last repo.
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
      if (last) {
        try {
          const res = await api.openRepo(last);
          if (!cancelled) { setRepo(res.repo.path); setInfo(res.repo); }
        } catch {
          try { localStorage.removeItem('gitatlas.repo'); } catch { /* ignore */ }
        }
      }
      if (!cancelled) setBooting(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Close the mobile drawer with Escape.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const loadState = useCallback(async (silent = false) => {
    const r = repoRef.current;
    if (!r) return;
    try {
      const [inf, st] = await Promise.all([api.repoInfo(r), api.worktreeStatus(r).catch(() => null)]);
      if (repoRef.current !== r) return;
      setInfo(inf);
      setStatus(st);
    } catch (e) {
      if (repoRef.current !== r) return;
      if (!silent) {
        toast.error('读取仓库状态失败', errorDetail(e) || errorText(e));
      }
    }
  }, [toast]);

  // Reload info/status whenever repo or revision changes.
  useEffect(() => {
    if (!repo) { setInfo(null); setStatus(null); return; }
    void loadState(true);
  }, [repo, revision, loadState]);

  // Poll status periodically and on window focus.
  useEffect(() => {
    if (!repo) return;
    const tick = () => { if (document.visibilityState === 'visible') void loadState(true); };
    const id = window.setInterval(tick, 12000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(id); window.removeEventListener('focus', tick); document.removeEventListener('visibilitychange', tick); };
  }, [repo, loadState]);

  const refresh = useCallback(() => {
    setRevision((v) => v + 1);
    void loadState(false);
  }, [loadState]);

  const manualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshTick((v) => v + 1);
    await loadState(false);
    setRevision((v) => v + 1);
    window.setTimeout(() => setRefreshing(false), 560);
  };

  const openRepo = useCallback((next: RepoInfo) => {
    setDrawerOpen(false);
    try { localStorage.setItem('gitatlas.repo', next.path); } catch { /* ignore */ }
    withViewTransition('view', () => {
      contentRef.current?.scrollTo(0, 0);
      setRepo(next.path);
      setInfo(next);
      setStatus(null);
      setRevision((v) => v + 1);
      setModalOpen(false);
      // Reset to a sensible landing view for the new repository.
      setView('history');
    });
  }, []);

  const navigate = useCallback((v: ViewKey) => {
    setDrawerOpen(false);
    if (v === view) return;
    withViewTransition('view', () => {
      contentRef.current?.scrollTo(0, 0);
      setView(v);
    });
  }, [view]);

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
      <div className="boot-screen">
        <div className="boot-logo boot-logo--err"><AlertTriangle size={26} /></div>
        <div className="boot-title">无法连接 GitAtlas 服务</div>
        <div className="boot-sub">请确认本地服务已启动（默认 http://127.0.0.1:3210），然后刷新页面。</div>
        <div className="boot-error">{bootError}</div>
        <button type="button" className="btn btn--primary" onClick={() => window.location.reload()}><RefreshCw size={14} /> 重新加载</button>
      </div>
    );
  }

  const meta = VIEW_META[view];
  const branchLabel = info ? (info.detached ? 'HEAD 分离' : info.isEmpty ? '（尚无提交）' : info.branch || '（未知分支）') : '';
  const syncLabel = info && info.upstream ? info.upstream + (info.ahead > 0 ? '↑' + info.ahead : '') + (info.behind > 0 ? '↓' + info.behind : '') : '';

  return (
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
              <span className="repo-switch__path">打开 / 新建 / 克隆</span>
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
          {(!repo || !info) && (
            <div className="nav-empty">
              <GitCommitHorizontal size={18} />
              <p>打开仓库后，这里会显示工作台、提交历史、分支、远程、标签、储藏与高级工具。</p>
            </div>
          )}
        </nav>

        <div className="sidebar__foot">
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

      <main className="main">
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
                  <div className="topbar__sub">{meta.sub}</div>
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
              {view === 'working' && <WorkingView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'history' && <HistoryView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'branches' && <BranchesView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'remotes' && <RemotesView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'tags' && <TagsView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'stash' && <StashView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'conflicts' && <ConflictsView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'tools' && <ToolsView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
              {view === 'journal' && <JournalView key={repo} repo={repo} info={info} revision={revision} refresh={refresh} navigate={navigate} />}
            </div>
          </>
        )}
      </main>

      {modalOpen && (
        <RepoModal mode="open" onClose={() => setModalOpen(false)} onDone={openRepo} />
      )}
    </div>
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
