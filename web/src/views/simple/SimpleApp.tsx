import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import {
  Activity, AlertTriangle, Archive, ArrowDownToLine, Check, CheckCircle2, ChevronDown, CloudUpload, FilePenLine,
  FolderOpen, GitBranch, GitCompareArrows, Loader2, MoreHorizontal, RefreshCw, ScrollText, Settings, Sparkles, Tag, Wrench,
} from 'lucide-react';
import { api } from '../../api';
import type { ViewKey } from '../../view-types';
import { Menu } from '../../components/Menu';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { FileEditorModal } from '../../components/FileEditorModal';
import { openSettings } from '../../lib/settings';
import { SmLogo } from './SmLogo';
import { SmError } from './SmError';
import { SimpleComposer } from './SimpleComposer';
import { SimpleTimeline } from './SimpleTimeline';
import { SimpleConflictPanel } from './SimpleConflictPanel';
import { SimpleBranchPanel } from './SimpleBranchPanel';
import { SimpleConnectModal } from './SimpleConnectModal';
import { operationWord, plainError, type PlainError, type SimpleViewProps } from './shared';
import { clearCommitDraft, loadCommitDraft, saveCommitDraft } from '../../lib/drafts';

const InsightsView = lazy(() => import('../InsightsView').then((m) => ({ default: m.InsightsView })));
const ProjectCompareView = lazy(() => import('../ProjectCompareView').then((m) => ({ default: m.ProjectCompareView })));
// 版本对比面板由 fe-history 提供，首次打开时按需加载。
const ComparePanel = lazy(() => import('../../components/ComparePanel').then((m) => ({ default: m.ComparePanel })));

interface CompareRequest { repo: string; base: string; head: string; mode: 'branch' | 'commit' }

interface Notice { text: string; tone: 'ok' | 'warn' }

export function SimpleApp({ repo, info, status, revision, refresh, onEnterPro, initialInsights, onInsightsConsumed, insightsOpen: insightsControlled, onInsightsChange, projectCompareOpen: projectCompareControlled, onProjectCompareChange }: {
  repo: string;
  info: RepoInfo;
  status: WorktreeStatus | null;
  revision: number;
  refresh: () => void;
  onOpenRepo: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  onEnterPro: (view?: ViewKey) => void;
  initialInsights?: boolean;
  onInsightsConsumed?: () => void;
  /** Controlled by the URL route when provided; local state remains the fallback. */
  insightsOpen?: boolean;
  onInsightsChange?: (open: boolean) => void;
  projectCompareOpen?: boolean;
  onProjectCompareChange?: (open: boolean) => void;
}) {
  const [branchOpen, setBranchOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [draft, setDraftState] = useState(() => loadCommitDraft(repo, info.branch));
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [editorPath, setEditorPath] = useState<{ path: string | null } | null>(null);
  const [compare, setCompare] = useState<CompareRequest | null>(null);
  const [error, setError] = useState<PlainError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [localInsights, setLocalInsights] = useState(!!initialInsights);
  const insightsOpen = insightsControlled ?? localInsights;
  const setInsightsOpen = (open: boolean) => {
    setLocalInsights(open);
    onInsightsChange?.(open);
  };
  const [localProjectCompare, setLocalProjectCompare] = useState(false);
  const projectCompareOpen = projectCompareControlled ?? localProjectCompare;
  const setProjectCompareOpen = (open: boolean) => {
    setLocalProjectCompare(open);
    onProjectCompareChange?.(open);
  };
  const refreshTimer = useRef<number | null>(null);
  const draftScopeRef = useRef(repo + '\0' + (info.branch || ''));

  // 草稿按项目 + 分支隔离：切分支时载入该分支自己的草稿，避免旧分支文案带到新分支。
  useEffect(() => {
    const scope = repo + '\0' + (info.branch || '');
    if (draftScopeRef.current === scope) return;
    draftScopeRef.current = scope;
    setDraftState(loadCommitDraft(repo, info.branch));
  }, [repo, info.branch]);

  const setDraft = (value: string) => {
    setDraftState(value);
    if (value) saveCommitDraft(repo, info.branch, value);
    else clearCommitDraft(repo, info.branch);
  };

  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // 版本对比：由时间线（或其它视图）派发，校验 repo 后再打开；极简模式只响应当前项目。
  useEffect(() => {
    function onCompare(e: Event) {
      const d = (e as CustomEvent).detail as { repo?: string; base?: string; head?: string; mode?: string } | undefined;
      if (!d || d.repo !== repo || !d.base) return;
      setCompare({ repo, base: d.base, head: d.head || 'HEAD', mode: d.mode === 'commit' ? 'commit' : 'branch' });
    }
    window.addEventListener('gitatlas:compare', onCompare);
    return () => window.removeEventListener('gitatlas:compare', onCompare);
  }, [repo]);

  // Ctrl+P 打开文件：由命令面板派发，detail.path 指定仓库内路径。
  useEffect(() => {
    function onOpenFile(e: Event) {
      const d = (e as CustomEvent).detail as { path?: string; repo?: string } | undefined;
      if (!d || typeof d.path !== 'string' || !d.path) return;
      if (d.repo && d.repo !== repo) return;
      setEditorPath({ path: d.path });
    }
    window.addEventListener('gitatlas:open-file', onOpenFile);
    return () => window.removeEventListener('gitatlas:open-file', onOpenFile);
  }, [repo]);

  // 消费一次「导入完成 → 打开项目数据」标记，之后切模式或返回工作台不会再次自动打开。
  useEffect(() => {
    if (initialInsights) onInsightsConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function openInsights() {
    setError(null);
    setNotice(null);
    if (projectCompareOpen) setProjectCompareOpen(false);
    setInsightsOpen(true);
  }

  function openProjectCompare() {
    setError(null);
    setNotice(null);
    if (insightsOpen) setInsightsOpen(false);
    setProjectCompareOpen(true);
  }

  function showNotice(text: string, tone: 'ok' | 'warn' = 'ok') {
    setError(null);
    setNotice({ text, tone });
  }

  function doRefresh() {
    setRefreshing(true);
    refresh();
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => setRefreshing(false), 700);
  }

  function openSwitcher() {
    window.dispatchEvent(new CustomEvent('gitatlas:open-switcher'));
  }

  const conflictCount = status?.counts.conflicted ?? 0;
  const ahead = info.ahead || 0;
  const behind = info.behind || 0;
  const hasRemote = info.remotes.length > 0;
  const upstreamRemote = info.upstream ? info.upstream.split('/')[0] : null;
  const remoteName = upstreamRemote && info.remotes.some((r) => r.name === upstreamRemote)
    ? upstreamRemote
    : (info.remotes.find((r) => r.name === 'origin')?.name ?? info.remotes[0]?.name ?? 'origin');

  async function sync() {
    if (syncing) return;
    setError(null);
    setNotice(null);
    if (!info.branch) {
      onEnterPro('branches');
      return;
    }
    if (!hasRemote) {
      setConnectOpen(true);
      return;
    }
    setSyncing(true);
    let pushing = false;
    try {
      if (behind > 0) {
        const res = await api.pull(repo, {
          remote: remoteName,
          branch: info.upstream ? undefined : info.branch,
          mode: 'merge',
          autostash: true,
        });
        if (res.conflicted) {
          showNotice('两边改到了同一处，请选择保留哪个版本。', 'warn');
          refresh();
        } else if (res.ok === false) {
          setError(plainError(res, '没能下载，请再试一次。'));
          refresh();
        } else {
          showNotice('已经下载到电脑了。');
          refresh();
        }
      } else if (ahead > 0 || !info.upstream) {
        pushing = true;
        const res = await api.push(repo, {
          remote: remoteName,
          branch: info.branch,
          setUpstream: !info.upstream,
          forceWithLease: false,
          tags: false,
        });
        if (res.ok === false) {
          // 推送被拒通常是因为网上有本地还没见过的新保存：补一次 fetch，
          // 让顶栏从「上传」切成「下载」，否则会卡在“先下载再上传”却没有下载入口。
          try { await api.fetchRemote(repo, remoteName, false); } catch { /* 保留原始推送错误 */ }
          setError(plainError(res, '没能上传，请再试一次。'));
          refresh();
        } else if (/Everything up-to-date/i.test(res.output || '')) {
          showNotice('网上已经是最新的了。');
          refresh();
        } else {
          showNotice('已经上传到网上了。');
          refresh();
        }
      } else {
        const res = await api.fetchRemote(repo, remoteName, false);
        if (res.ok === false) {
          setError(plainError(res, '没能检查网上的内容，请再试一次。'));
        } else {
          showNotice('已经检查过了。');
        }
        refresh();
      }
    } catch (err) {
      // 推送被拒通常是 HTTP 422：网上有本地还没见过的新保存。补一次 fetch，
      // 否则顶栏仍停在「上传」，用户会卡在“先下载再上传”却没有下载入口。
      if (pushing) {
        try { await api.fetchRemote(repo, remoteName, false); } catch { /* 保留原始推送错误 */ }
      }
      setError(plainError(err, pushing ? '没能上传，请再试一次。' : behind > 0 ? '没能下载，请再试一次。' : '没能完成，请再试一次。'));
      refresh();
    } finally {
      setSyncing(false);
    }
  }

  const op = info.operation;
  const branchLocked = info.detached || !!op || !info.branch;
  const branchTitle = branchLocked
    ? (op ? `${operationWord(op.type)}中，先处理完再切换分支` : '当前不在分支上，不能切换分支')
    : `分支：${info.branch}，点击切换`;
  let syncLabel: string;
  let syncCls: string;
  let syncIcon: ReactNode;
  let syncTitle: string;
  let syncAction = () => { void sync(); };
  if (op) {
    // 合并/变基等进行中时禁用同步，避免在未完成的操作上再拉取或推送。
    syncLabel = operationWord(op.type) + '中';
    syncCls = 'sm-sync--none';
    syncIcon = <Loader2 size={13} className="sm-spin" />;
    syncTitle = '先处理完当前操作';
    syncAction = () => {};
  } else if (!info.branch) {
    syncLabel = '选择分支';
    syncCls = 'sm-sync--none';
    syncIcon = <GitBranch size={13} />;
    syncTitle = '选择或新建一个分支';
    syncAction = () => onEnterPro('branches');
  } else if (behind > 0) {
    syncLabel = syncing ? '下载中' : `下载 ${behind} 次`;
    syncCls = 'sm-sync--down';
    syncIcon = syncing ? <Loader2 size={13} className="sm-spin" /> : <ArrowDownToLine size={13} />;
    syncTitle = '网上有新的保存还没下载';
  } else if (!hasRemote) {
    syncLabel = '上传到网上';
    syncCls = 'sm-sync--up';
    syncIcon = <CloudUpload size={13} />;
    syncTitle = '连接网上保存位置并上传';
  } else if (ahead > 0 || !info.upstream) {
    syncLabel = syncing ? '上传中' : ahead > 0 ? `上传 ${ahead} 次` : '上传到网上';
    syncCls = 'sm-sync--up';
    syncIcon = syncing ? <Loader2 size={13} className="sm-spin" /> : <CloudUpload size={13} />;
    syncTitle = '电脑上有还没上传的保存';
  } else {
    syncLabel = syncing ? '检查中' : '已同步';
    syncCls = 'sm-sync--ok';
    syncIcon = syncing ? <Loader2 size={13} className="sm-spin" /> : <Check size={13} />;
    syncTitle = '电脑和网上一样，点击检查新内容';
  }

  const viewProps: SimpleViewProps = {
    repo, info, status, revision, refresh,
    openPro: (view) => onEnterPro(view),
  };

  return (
    <div className="sm-app">
      <header className="sm-top">
        <div className="sm-top__inner">
          <div className="sm-top__left">
            <SmLogo size={22} id="sm-top-logo" />
            <button
              type="button"
              className="sm-repo-btn"
              title={info.path}
              aria-label={`切换项目，当前：${info.name}`}
              onClick={openSwitcher}
            >
              <span className="sm-repo-btn__name">{info.name}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            {(info.branch || info.detached) && (
              <button
                type="button"
                className="sm-branch sm-branch--btn"
                title={branchTitle}
                aria-label={info.branch ? `当前分支：${info.branch}，点击切换` : '当前不在分支上'}
                disabled={branchLocked}
                onClick={() => setBranchOpen(true)}
              >
                <GitBranch size={11} aria-hidden="true" />
                <span className="sm-branch__name">{info.branch || '未在分支上'}</span>
              </button>
            )}
          </div>
          <div className="sm-top__right">
            <button
              type="button"
              className={`sm-sync ${syncCls}`}
              onClick={syncAction}
              disabled={syncing || !!op}
              title={syncTitle}
              aria-label={syncTitle}
            >
              {syncIcon}
              {syncLabel}
            </button>
            <button
              type="button"
              className="sm-icon-btn"
              onClick={doRefresh}
              aria-label="刷新项目"
              title="刷新"
            >
              <RefreshCw size={15} className={refreshing ? 'sm-spin' : undefined} />
            </button>
            <button
              type="button"
              className={`sm-icon-btn${insightsOpen ? ' sm-icon-btn--active' : ''}`}
              onClick={() => { if (insightsOpen) setInsightsOpen(false); else openInsights(); }}
              aria-label={insightsOpen ? '返回工作台' : '项目数据'}
              aria-pressed={insightsOpen}
              title={insightsOpen ? '返回工作台' : '项目数据'}
            >
              <Activity size={15} />
            </button>
            <button
              type="button"
              className={`sm-icon-btn${projectCompareOpen ? ' sm-icon-btn--active' : ''}`}
              onClick={() => { if (projectCompareOpen) setProjectCompareOpen(false); else openProjectCompare(); }}
              aria-label={projectCompareOpen ? '返回工作台' : '项目对比'}
              aria-pressed={projectCompareOpen}
              title={projectCompareOpen ? '返回工作台' : '项目对比'}
            >
              <GitCompareArrows size={15} />
            </button>
            <Menu
              align="right"
              label="更多"
              trigger={<MoreHorizontal size={16} />}
              items={[
                { label: '项目数据', icon: <Activity size={14} />, onClick: openInsights },
                { label: '项目对比', icon: <GitCompareArrows size={14} />, onClick: openProjectCompare },
                { label: '打开另一个项目', icon: <FolderOpen size={14} />, onClick: openSwitcher },
                'sep',
                { label: '切换分支', icon: <GitBranch size={14} />, disabled: branchLocked, onClick: () => setBranchOpen(true) },
                { label: '分支和版本', icon: <GitBranch size={14} />, onClick: () => onEnterPro('branches') },
                { label: '标签', icon: <Tag size={14} />, onClick: () => onEnterPro('tags') },
                { label: '暂存箱', icon: <Archive size={14} />, onClick: () => onEnterPro('stash') },
                { label: '逐文件改动', icon: <FilePenLine size={14} />, onClick: () => onEnterPro('working') },
                { label: '冲突处理', icon: <AlertTriangle size={14} />, onClick: () => onEnterPro('conflicts') },
                { label: '高级工具', icon: <Wrench size={14} />, onClick: () => onEnterPro('tools') },
                { label: '操作记录', icon: <ScrollText size={14} />, onClick: () => onEnterPro('journal') },
                { label: '设置', icon: <Settings size={14} />, onClick: () => openSettings('general') },
                'sep',
                { label: '专业模式', icon: <Sparkles size={14} />, onClick: () => onEnterPro('working') },
              ]}
            />
          </div>
        </div>
      </header>

      <main className="sm-main" id="sm-main" tabIndex={-1}>
        <ErrorBoundary resetKey={`${repo}:${info.branch ?? ''}:${insightsOpen ? 'insights' : projectCompareOpen ? 'project-compare' : 'main'}`}>
        <div className="sm-container">
          {insightsOpen ? (
            <Suspense fallback={<div className="sm-loading sm-loading--page"><Loader2 size={14} className="sm-spin" /> 正在加载…</div>}>
              <InsightsView repo={repo} revision={revision} />
            </Suspense>
          ) : projectCompareOpen ? (
            <Suspense fallback={<div className="sm-loading sm-loading--page"><Loader2 size={14} className="sm-spin" /> 正在加载…</div>}>
              <ProjectCompareView
                repo={repo}
                info={info}
                dirty={status ? status.counts.staged + status.counts.unstaged + status.counts.untracked : 0}
                revision={revision}
                onOpenRemotes={() => onEnterPro('remotes')}
              />
            </Suspense>
          ) : (
          <>
          {notice && (
            <div className={`sm-notice sm-notice--${notice.tone}`} role="status">
              {notice.tone === 'ok' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
              <span>{notice.text}</span>
            </div>
          )}
          {error && (
            <SmError
              error={error}
              onDismiss={() => setError(null)}
              repo={repo}
              onDone={refresh}
              onOpenRemotes={() => onEnterPro('remotes')}
            />
          )}

          {!status ? (
            <div className="sm-loading sm-loading--page">
              <Loader2 size={14} className="sm-spin" /> 正在读取项目…
            </div>
          ) : conflictCount > 0 || op ? (
            <SimpleConflictPanel {...viewProps} onNotice={showNotice} />
          ) : (
            <SimpleComposer {...viewProps} draft={draft} onDraftChange={setDraft} onNotice={showNotice} />
          )}

          <SimpleTimeline repo={repo} revision={revision} onNewFile={() => setEditorPath({ path: null })} onOpenPro={onEnterPro} />
          </>
          )}
        </div>
        </ErrorBoundary>
      </main>

      {branchOpen && !info.detached && !info.operation && info.branch && (
        <SimpleBranchPanel
          repo={repo}
          info={info}
          status={status}
          draft={draft}
          onDraftChange={setDraft}
          refresh={refresh}
          onNotice={showNotice}
          onClose={() => setBranchOpen(false)}
        />
      )}

      {connectOpen && info.branch && (
        <SimpleConnectModal
          repo={repo}
          branch={info.branch}
          onClose={() => setConnectOpen(false)}
          refresh={refresh}
          onDone={(text) => showNotice(text)}
        />
      )}

      {editorPath && (
        <FileEditorModal
          repo={repo}
          path={editorPath.path}
          initialContent={editorPath.path === null ? '' : undefined}
          onClose={() => setEditorPath(null)}
          onSaved={() => { refresh(); }}
        />
      )}

      {compare && (
        <Suspense fallback={null}>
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
    </div>
  );
}
