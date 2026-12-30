import { useEffect, useMemo, useRef, useState } from 'react';
import {
  GitCommitHorizontal, Search, ChevronDown, RotateCcw, Undo2, GitBranch, Tag,
  RefreshCw, X, FileText, GitCommit, AlertTriangle, Layers, ListTree, Eye,
  GitCompareArrows, History, FileSearch,
} from 'lucide-react';
import type { CommitDetail, CommitFile, LogResult, BlameLine, DiffResult } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { GrepResult } from '../api';
import type { ViewProps } from '../view-types';
import { layoutGraph } from '../lib/graph';
import { GraphCell, GRAPH_ROW_H, GRAPH_ROW_REFS_H } from '../components/CommitGraph';
import { DiffView } from '../components/DiffView';
import { ComparePanel } from '../components/ComparePanel';
import { FileHistoryModal } from '../components/FileHistory';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { Collapse, RefPill, CopyButton, StatAddDel, Spinner, EmptyState } from '../components/ui';
import { fmtDate, fmtClock, fileBase, fileDir } from '../lib/format';
import { useQuery } from '../lib/useQuery';
import { buildQueryKey, isAbortError } from '../lib/query';
import { VirtualList } from '../components/VirtualList';

const PAGE = 60;
const MAX_ROW_REFS = 4;

interface Filters { ref: string; search: string; author: string; path: string }
const EMPTY_FILTERS: Filters = { ref: 'all', search: '', author: '', path: '' };

type HistoryProps = ViewProps & {
  routeRef?: string | null;
  routePath?: string | null;
  onRouteQuery?: (q: { ref: string | null; path: string | null }) => void;
};

export default function HistoryView({ repo, info, revision, refresh, routeRef = null, routePath = null, onRouteQuery }: HistoryProps) {
  const toast = useToast();
  const confirm = useConfirm();

  const [filters, setFilters] = useState<Filters>(() => ({ ...EMPTY_FILTERS, ref: routeRef || 'all', path: routePath || '' }));
  const [draft, setDraft] = useState<Filters>(() => ({ ...EMPTY_FILTERS, ref: routeRef || 'all', path: routePath || '' }));
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const [showMore, setShowMore] = useState(false);

  // Sync ref/path from browser back/forward without clobbering search/author or
  // re-running a query for values this view just emitted into the URL itself.
  useEffect(() => {
    const wantRef = routeRef || 'all';
    const wantPath = routePath || '';
    const cur = filtersRef.current;
    if (cur.ref === wantRef && (cur.path || '') === wantPath) return;
    setFilters({ ...cur, ref: wantRef, path: wantPath });
    setDraft((d) => ({ ...d, ref: wantRef, path: wantPath }));
  }, [routeRef, routePath]);

  const emitRoute = (f: Filters) => {
    onRouteQuery?.({ ref: f.ref === 'all' ? null : f.ref || null, path: f.path.trim() ? f.path.trim() : null });
  };

  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const selectedShaRef = useRef<string | null>(null);
  selectedShaRef.current = selectedSha;

  const [tab, setTab] = useState<'files' | 'blame'>('files');
  const [fileSel, setFileSel] = useState<string | null>(null);
  const [fileReq, setFileReq] = useState<{ sha: string; path: string } | null>(null);

  const [blamePath, setBlamePath] = useState('');
  const blamePathRef = useRef('');
  blamePathRef.current = blamePath;
  const [blameReq, setBlameReq] = useState<{ sha: string; path: string } | null>(null);
  const [blameNonce, setBlameNonce] = useState(0);
  const [blameExtra, setBlameExtra] = useState<{ key: string; lines: BlameLine[]; hasMore: boolean } | null>(null);
  const [blameAll, setBlameAll] = useState<{ key: string; lines: BlameLine[] } | null>(null);
  const [blameVisible, setBlameVisible] = useState(300);
  const [blameMoreLoading, setBlameMoreLoading] = useState(false);

  const [prompt, setPrompt] = useState<null | { kind: 'branch' | 'tag'; sha: string }>(null);
  const [busy, setBusy] = useState(false);

  // Compare panel: opened from top button (picker), two checked commits, or detail "与当前版本比较".
  const [compare, setCompare] = useState<null | { base?: string; head?: string; mode?: 'branch' | 'commit' }>(null);
  const [compareSel, setCompareSel] = useState<string[]>([]);
  const toggleCompare = (sha: string) => {
    setCompareSel((prev) => {
      if (prev.includes(sha)) return prev.filter((s) => s !== sha);
      if (prev.length >= 2) return [prev[1], sha];
      return [...prev, sha];
    });
  };

  // File history modal + "restore file to HEAD" availability checks.
  const [fileHistory, setFileHistory] = useState<string | null>(null);
  const [headFile, setHeadFile] = useState<{ path: string; exists: boolean } | null>(null);
  const [fileDirty, setFileDirty] = useState(false);
  const [restoringFile, setRestoringFile] = useState(false);

  // Repository content search (git grep).
  const [searchMode, setSearchMode] = useState<'commits' | 'content'>('commits');
  const [contentQuery, setContentQuery] = useState('');
  const [grepResult, setGrepResult] = useState<GrepResult | null>(null);
  const [grepLoading, setGrepLoading] = useState(false);
  const [grepError, setGrepError] = useState<unknown>(null);
  const grepSeq = useRef(0);

  // First page comes from the shared query cache (SWR + abort/seq guard + dedupe).
  const logKey = buildQueryKey({
    repo,
    kind: 'history/log',
    ref: filters.ref === 'all' ? null : filters.ref,
    args: { search: filters.search, author: filters.author, path: filters.path, limit: PAGE },
  });
  const logKeyRef = useRef(logKey);
  logKeyRef.current = logKey;
  const logQuery = useQuery<LogResult>(
    logKey,
    (signal) => api.log(repo, {
      limit: PAGE,
      ref: filters.ref === 'all' ? undefined : filters.ref,
      search: filters.search || undefined,
      author: filters.author || undefined,
      path: filters.path || undefined,
    }, signal),
    { refreshToken: revision, staleTime: 15_000 },
  );
  const log = logQuery.data ?? null;
  const loading = logQuery.loading;
  const logError = logQuery.error;
  useEffect(() => {
    if (logError && !isAbortError(logError)) toast.error('读取提交历史失败', errorDetail(logError) || errorText(logError));
  }, [logError, toast]);

  // Extra pages ("加载更多") are kept locally per log key; refreshes reset pagination like before.
  const [more, setMore] = useState<{ key: string; commits: LogResult['commits']; hasMore: boolean; headSha: string | null } | null>(null);
  useEffect(() => {
    setMore(null);
  }, [logKey, revision]);
  const moreActive = more && more.key === logKey ? more : null;
  const commits = useMemo(() => [...(log?.commits ?? []), ...(moreActive?.commits ?? [])], [log, moreActive]);
  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const hasMore = moreActive ? moreActive.hasMore : (log?.hasMore ?? false);
  const headSha = (moreActive ? moreActive.headSha : log?.headSha) ?? info.headSha;

  // Compare picks are scoped to the current query; drop commits that vanished after a rewrite.
  useEffect(() => { setCompareSel([]); }, [logKey]);
  useEffect(() => {
    if (compareSel.length === 0) return;
    setCompareSel((prev) => {
      const next = prev.filter((sha) => commits.some((c) => c.sha === sha));
      return next.length === prev.length ? prev : next;
    });
  }, [commits, compareSel.length]);

  // QuickSwitcher / App can focus a commit via window event 'gitatlas:history-focus' { detail: { sha } }.
  useEffect(() => {
    const onFocus = (ev: Event) => {
      const sha = (ev as CustomEvent<{ sha?: string }>).detail?.sha;
      if (typeof sha !== 'string' || !sha) return;
      setSelectedSha(sha);
    };
    window.addEventListener('gitatlas:history-focus', onFocus as EventListener);
    return () => window.removeEventListener('gitatlas:history-focus', onFocus as EventListener);
  }, []);

  // Reset content-search / modal state when the repository changes.
  useEffect(() => {
    grepSeq.current++;
    setGrepResult(null);
    setGrepError(null);
    setGrepLoading(false);
    setContentQuery('');
    setSearchMode('commits');
    setFileHistory(null);
    setCompare(null);
  }, [repo]);

  const loadMore = async () => {
    if (!log || loadingMoreRef.current || !hasMore) return;
    const keyAtStart = logKey;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const res = await api.log(repo, {
        limit: PAGE,
        skip: commits.length,
        ref: filters.ref === 'all' ? undefined : filters.ref,
        search: filters.search || undefined,
        author: filters.author || undefined,
        path: filters.path || undefined,
      });
      if (logKeyRef.current !== keyAtStart) return;
      setMore({ key: keyAtStart, commits: [...(moreActive?.commits ?? []), ...res.commits], hasMore: res.hasMore, headSha: res.headSha });
    } catch (e) {
      if (logKeyRef.current === keyAtStart) toast.error('加载更多提交失败', errorDetail(e) || errorText(e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  };

  // Keep selection valid when the first page/filter result changes (e.g. rewritten history).
  useEffect(() => {
    if (!log) return undefined;
    let cancelled = false;
    const first = log.commits[0]?.sha ?? null;
    const prev = selectedShaRef.current;
    if (!prev) {
      setSelectedSha(first);
    } else if (prev !== first && !log.commits.some((c) => c.sha === prev)) {
      // 轮询的首页/筛选结果可能不含已选提交；确认它确实消失（被重写/清理）后才改选。
      void api.commitDetail(repo, prev)
        .then(() => { /* 提交仍在（可能在后续分页），保留选中。 */ })
        .catch(() => {
          if (cancelled) return;
          setSelectedSha((cur) => (cur === prev ? first : cur));
        });
    }
    return () => { cancelled = true; };
  }, [log, repo]);

  // Detail read is cached per selected SHA and revalidated on revision bumps.
  const detailKey = selectedSha ? buildQueryKey({ repo, kind: 'history/detail', ref: selectedSha }) : null;
  const detailQuery = useQuery<CommitDetail>(
    detailKey,
    (signal) => api.commitDetail(repo, selectedSha as string, false, signal),
    { refreshToken: revision, staleTime: 15_000 },
  );
  const detail = selectedSha ? (detailQuery.data ?? null) : null;
  const isViewingHead = Boolean(detail && detail.sha === headSha);
  const detailLoading = Boolean(selectedSha) && detailQuery.loading;
  const detailError = detailQuery.error;
  useEffect(() => {
    if (!detailError || isAbortError(detailError) || detailQuery.data) return;
    toast.error('读取提交详情失败', errorDetail(detailError) || errorText(detailError));
  }, [detailError, detailQuery.data, toast]);

  // Reset per-selection UI state as soon as the selected commit changes.
  const detailShaRef = useRef<string | null>(null);
  useEffect(() => {
    const selectionChanged = detailShaRef.current !== selectedSha;
    detailShaRef.current = selectedSha;
    if (!selectionChanged) return;
    setFileSel(null);
    setFileReq(null);
    setBlameReq(null);
    setBlameExtra(null);
    setBlameAll(null);
    setBlameVisible(300);
    setBlamePath('');
  }, [selectedSha]);

  // When detail data arrives, initialise defaults for a new selection; on revision refreshes
  // keep file selection, file diff and blame target, only falling back if the file vanished.
  const detailAppliedShaRef = useRef<string | null>(null);
  useEffect(() => {
    if (!detail) return;
    if (detailAppliedShaRef.current !== detail.sha) {
      detailAppliedShaRef.current = detail.sha;
      setFileSel(null);
      setFileReq(null);
      setBlameReq(null);
      setBlameExtra(null);
      setBlameAll(null);
      const first = detail.files.find((f) => f.status !== 'D');
      setBlamePath(first ? first.path : '');
      return;
    }
    setFileSel((prev) => (prev && detail.files.some((f) => f.path === prev) ? prev : null));
    setFileReq((prev) => (prev && prev.sha === detail.sha && detail.files.some((f) => f.path === prev.path) ? prev : null));
    setBlamePath((prev) => {
      if (prev && detail.files.some((f) => f.path === prev)) return prev;
      const first = detail.files.find((f) => f.status !== 'D');
      return first ? first.path : '';
    });
    if (!blamePathRef.current || !detail.files.some((f) => f.path === blamePathRef.current)) {
      setBlameReq(null);
      setBlameExtra(null);
      setBlameAll(null);
    }
  }, [detail]);

  // File diff read is cached per (sha, path).
  const fileDiffKey = fileReq ? buildQueryKey({ repo, kind: 'history/file-diff', ref: fileReq.sha, args: { path: fileReq.path } }) : null;
  const fileDiffQuery = useQuery<{ path: string; unified: string; binary: boolean }>(
    fileDiffKey,
    (signal) => api.fileDiff(repo, fileReq!.sha, fileReq!.path, signal),
    { refreshToken: revision, staleTime: 60_000 },
  );
  const fileDiff = fileReq ? (fileDiffQuery.data ?? null) : null;
  const fileDiffLoading = Boolean(fileReq) && fileDiffQuery.loading;
  const fileDiffError = fileDiffQuery.error;
  useEffect(() => {
    if (fileDiffError && !isAbortError(fileDiffError)) toast.error('读取文件差异失败', errorDetail(fileDiffError) || errorText(fileDiffError));
  }, [fileDiffError, toast]);

  // Does the selected file exist in HEAD? (git blame on HEAD exits 128 when the path is absent.)
  useEffect(() => {
    if (!fileSel) { setHeadFile(null); return undefined; }
    let cancelled = false;
    const ac = new AbortController();
    setHeadFile(null);
    api.blame(repo, fileSel, 'HEAD', { offset: 0, limit: 1 }, ac.signal)
      .then(() => { if (!cancelled) setHeadFile({ path: fileSel, exists: true }); })
      .catch((e) => {
        if (cancelled || isAbortError(e)) return;
        setHeadFile({ path: fileSel, exists: false });
      });
    return () => { cancelled = true; ac.abort(); };
  }, [repo, fileSel, revision]);

  // When viewing HEAD, restoring to HEAD is only useful if the working tree / index differs from HEAD.
  useEffect(() => {
    if (!fileSel || !isViewingHead) { setFileDirty(false); return undefined; }
    let cancelled = false;
    const dirty = (d: DiffResult) => Boolean(d.unified.trim()) || d.untracked || d.oldText !== d.newText;
    Promise.all([api.worktreeDiff(repo, fileSel, false), api.worktreeDiff(repo, fileSel, true)])
      .then(([unstaged, stagedDiff]) => { if (!cancelled) setFileDirty(dirty(unstaged) || dirty(stagedDiff)); })
      .catch(() => { if (!cancelled) setFileDirty(false); });
    return () => { cancelled = true; };
  }, [repo, fileSel, isViewingHead, detail, revision]);

  const showRestoreFile = Boolean(
    fileSel && headFile && headFile.path === fileSel && headFile.exists && (!isViewingHead || fileDirty),
  );

  // Blame first window is cached per (sha, path); extra pages / "show all" stay local.
  const blameKey = blameReq ? buildQueryKey({ repo, kind: 'history/blame', ref: blameReq.sha, args: { path: blameReq.path, limit: 300 } }) : null;
  const blameKeyRef = useRef(blameKey);
  blameKeyRef.current = blameKey;
  const blameQuery = useQuery<{ lines: BlameLine[]; hasMore?: boolean }>(
    blameKey,
    (signal) => api.blame(repo, blameReq!.path, blameReq!.sha, { offset: 0, limit: 300 }, signal),
    { refreshToken: `${revision}:${blameNonce}`, staleTime: 30_000 },
  );
  const blameError = blameQuery.error;
  useEffect(() => {
    if (blameError && !isAbortError(blameError)) toast.error('行级追溯失败', errorDetail(blameError) || errorText(blameError));
  }, [blameError, toast]);
  const blameBase = blameQuery.data;
  const blameAllActive = blameAll && blameAll.key === blameKey ? blameAll : null;
  const blameExtraActive = blameExtra && blameExtra.key === blameKey ? blameExtra : null;
  const blame = !blameReq || !blameBase
    ? null
    : blameAllActive
      ? blameAllActive.lines
      : [...blameBase.lines, ...(blameExtraActive?.lines ?? [])];
  const blameLoading = Boolean(blameReq) && blameQuery.loading;
  const blameHasMore = blameAllActive ? false : blameExtraActive ? blameExtraActive.hasMore : !!blameBase?.hasMore;

  const applyDraft = () => {
    const next: Filters = { ...draft, search: draft.search.trim(), author: draft.author.trim(), path: draft.path.trim() };
    setFilters(next);
    setDraft(next);
    emitRoute(next);
  };
  const resetFilters = () => {
    setDraft(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
    onRouteQuery?.({ ref: null, path: null });
  };
  const activeFilterCount = (filters.search ? 1 : 0) + (filters.author ? 1 : 0) + (filters.path ? 1 : 0) + (filters.ref !== 'all' ? 1 : 0);

  const runGrep = async () => {
    const q = contentQuery.trim();
    if (!q) { setGrepResult(null); setGrepError(null); return; }
    const token = ++grepSeq.current;
    setGrepLoading(true);
    setGrepError(null);
    try {
      const ref = filters.ref === 'all' ? undefined : filters.ref;
      const res = await api.grep(repo, q, ref);
      if (grepSeq.current !== token) return;
      setGrepResult(res);
      setGrepLoading(false);
    } catch (e) {
      if (grepSeq.current !== token) return;
      setGrepError(e);
      setGrepLoading(false);
    }
  };

  const toggleContentMode = () => {
    if (searchMode === 'commits') {
      if (!contentQuery.trim() && draft.search.trim()) setContentQuery(draft.search.trim());
      setSearchMode('content');
    } else {
      setSearchMode('commits');
    }
  };

  const openGrepHit = (m: GrepResult['matches'][number]) => {
    window.dispatchEvent(new CustomEvent('gitatlas:open-file', { detail: { path: m.path } }));
  };

  const openFileDiff = (f: CommitFile) => {
    if (!detail) return;
    setFileSel(f.path);
    setFileReq({ sha: detail.sha, path: f.path });
  };

  const doBlame = () => {
    const path = blamePath.trim();
    if (!path || !selectedSha) return;
    setBlameExtra(null);
    setBlameAll(null);
    setBlameVisible(300);
    setBlameReq({ sha: selectedSha, path });
    // Explicit 追溯 always refreshes the first window, even when this key is cached.
    setBlameNonce((n) => n + 1);
  };

  const loadMoreBlame = async (all = false) => {
    if (!blame || !blameReq || !blameKey || blameMoreLoading) return;
    const keyAtStart = blameKey;
    const loaded = blame.length;
    setBlameMoreLoading(true);
    try {
      const res = all
        ? await api.blame(repo, blameReq.path, blameReq.sha)
        : await api.blame(repo, blameReq.path, blameReq.sha, { offset: loaded, limit: 500 });
      if (blameKeyRef.current !== keyAtStart) return;
      if (all) {
        setBlameAll({ key: keyAtStart, lines: res.lines });
        setBlameExtra(null);
        setBlameVisible(res.lines.length);
      } else {
        setBlameExtra((prev) => ({
          key: keyAtStart,
          lines: [...(prev && prev.key === keyAtStart ? prev.lines : []), ...res.lines],
          hasMore: !!res.hasMore,
        }));
        setBlameVisible((n) => n + 500);
      }
    } catch (e) {
      if (blameKeyRef.current === keyAtStart) toast.error('行级追溯失败', errorDetail(e) || errorText(e));
    } finally {
      setBlameMoreLoading(false);
    }
  };

  const runGitOp = async (fn: () => Promise<{ ok: boolean; conflicted?: boolean; output: string; message?: string }>, okTitle: string, failTitle: string, undoable = false) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res.conflicted) {
        toast.info(okTitle + ' — 出现冲突', '请前往「冲突解决」处理冲突后继续。');
      } else if (undoable) {
        toast.success(okTitle, res.message || undefined, {
          label: '撤销',
          onClick: async () => {
            try {
              await api.undoLast(repo);
              refresh();
            } catch (e) {
              toast.error('撤销失败', errorDetail(e) || errorText(e));
            }
          },
        });
      } else {
        toast.success(okTitle, res.message || undefined);
      }
      refresh();
    } catch (e) {
      toast.error(failTitle, errorDetail(e) || errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const doReset = async (mode: 'soft' | 'mixed' | 'hard') => {
    if (!detail) return;
    const label = mode === 'soft' ? '软重置（--soft）' : mode === 'mixed' ? '混合重置（--mixed）' : '硬重置（--hard）';
    const ok = await confirm({
      title: '重置当前分支到 ' + detail.shortSha,
      message: mode === 'hard'
        ? '将把当前分支移动到该提交，并丢弃工作区与暂存区的全部更改（' + label + '）。'
        : '将把当前分支移动到该提交，' + (mode === 'soft' ? '暂存区与工作区保持不变。' : '暂存区被清空，工作区更改保留。'),
      confirmLabel: '执行' + label,
      danger: mode === 'hard',
    });
    if (!ok) return;
    await runGitOp(() => api.reset(repo, detail.sha, mode), '已重置到 ' + detail.shortSha + '（' + mode + '）', '重置失败', true);
  };

  const doRevert = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: '还原提交 ' + detail.shortSha,
      message: '将创建一个新提交来反向撤销该提交的更改。',
      confirmLabel: '还原提交',
    });
    if (!ok) return;
    await runGitOp(() => api.revert(repo, detail.sha), '已还原提交 ' + detail.shortSha, '还原失败');
  };

  const doCherryPick = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: '挑选提交 ' + detail.shortSha,
      message: '将该提交的更改应用到当前分支。',
      confirmLabel: '挑选到当前分支',
    });
    if (!ok) return;
    await runGitOp(() => api.cherryPick(repo, detail.sha), '已挑选提交 ' + detail.shortSha, '挑选提交失败');
  };

  const doRestoreFile = async () => {
    if (!fileSel || !detail) return;
    const path = fileSel;
    const ok = await confirm({
      title: '恢复此文件到当前版本？',
      message: '用当前版本覆盖「' + path + '」，未提交的改动会被覆盖（可撤销）。',
      confirmLabel: '恢复此文件',
      danger: true,
    });
    if (!ok) return;
    setRestoringFile(true);
    try {
      const res = await api.restoreFile(repo, path, 'HEAD');
      toast.success('已恢复文件到当前版本', res.message || undefined, {
        label: '撤销',
        onClick: async () => {
          try {
            await api.undoLast(repo);
            refresh();
          } catch (e) {
            toast.error('撤销失败', errorDetail(e) || errorText(e));
          }
        },
      });
      refresh();
    } catch (e) {
      toast.error('恢复文件失败', errorDetail(e) || errorText(e));
    } finally {
      setRestoringFile(false);
    }
  };

  const submitPrompt = async (value: string) => {
    if (!prompt) return;
    const v = value.trim();
    try {
      if (prompt.kind === 'branch') {
        const res = await api.createBranch(repo, { name: v, startPoint: prompt.sha, checkout: false });
        toast.success('已创建分支 ' + v, res.message || undefined);
      }
      setPrompt(null);
      refresh();
    } catch (e) {
      toast.error(prompt.kind === 'branch' ? '创建分支失败' : '创建标签失败', errorDetail(e) || errorText(e));
      throw e;
    }
  };

  const graphWidth = Math.max(60, graph.laneCount * 18 + 30);
  const selCommitFile = detail && fileSel ? detail.files.find((x) => x.path === fileSel) ?? null : null;

  return (
    <div className="history">
      <div className="hist-list card">
        <div className="hist-filters">
          <div className="hist-filters__row">
            <div className="search-box" style={{ flex: 1, minWidth: 170 }}>
              <Search size={14} />
              {searchMode === 'content' ? (
                <input className="input input--sm" placeholder="搜索文件内容…" value={contentQuery}
                  onChange={(e) => setContentQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void runGrep(); }} aria-label="搜索文件内容" />
              ) : (
                <input className="input input--sm" placeholder="搜索提交信息…" value={draft.search}
                  onChange={(e) => setDraft((d) => ({ ...d, search: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === 'Enter') applyDraft(); }} aria-label="搜索提交信息" />
              )}
            </div>
            <button type="button" className={'btn btn--sm' + (searchMode === 'content' ? ' is-active btn--primary' : ' btn--ghost')} onClick={toggleContentMode} aria-pressed={searchMode === 'content'} title="搜索文件内容（git grep）"><FileSearch size={13} /> 文件内容</button>
            <div className="select-wrap" style={{ width: 150 }}>
              <select className="select select--sm" value={draft.ref} onChange={(e) => {
                const ref = e.target.value;
                setDraft((d) => ({ ...d, ref }));
                const next: Filters = { ...filtersRef.current, ref };
                setFilters(next);
                emitRoute(next);
              }} aria-label="按引用筛选">
                <option value="all">所有引用</option>
                {info.branch && <option value={info.branch}>当前分支 · {info.branch}</option>}
                {(info.branchNames ?? []).filter((b) => b !== info.branch).map((b) => <option key={b} value={b}>分支 · {b}</option>)}
                {(info.tagNames ?? []).map((t) => <option key={t} value={t}>标签 · {t}</option>)}
                {draft.ref !== 'all' && draft.ref !== info.branch && !(info.branchNames ?? []).includes(draft.ref) && !(info.tagNames ?? []).includes(draft.ref) && (
                  <option value={draft.ref}>引用 · {draft.ref}</option>
                )}
              </select>
            </div>
            <button type="button" className="btn btn--sm btn--primary" onClick={() => { if (searchMode === 'content') void runGrep(); else applyDraft(); }}><Search size={13} /> 查询</button>
            {activeFilterCount > 0 && <button type="button" className="btn btn--sm btn--ghost" onClick={resetFilters} title="清空筛选"><X size={13} /> 清空</button>}
            <button type="button" className={'btn btn--sm btn--ghost' + (showMore ? ' is-active' : '')} onClick={() => setShowMore((s) => !s)} title="更多筛选条件">
              更多 <ChevronDown size={13} className={'chev' + (showMore ? ' is-open' : '')} />
            </button>
            <button type="button" className="btn btn--sm" onClick={() => setCompare({})} title="选择基准与目标进行比较"><GitCompareArrows size={13} /> 比较…</button>
          </div>
          <Collapse open={showMore}>
            <div className="hist-filters__row hist-filters__more">
              <input className="input input--sm" style={{ flex: 1 }} placeholder="作者（姓名或邮箱）" value={draft.author}
                onChange={(e) => setDraft((d) => ({ ...d, author: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter') applyDraft(); }} aria-label="按作者筛选" />
              <input className="input input--sm input--mono" style={{ flex: 1 }} placeholder="文件路径（如 src/app.ts）" value={draft.path}
                onChange={(e) => setDraft((d) => ({ ...d, path: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter') applyDraft(); }} aria-label="按文件路径筛选" />
            </div>
          </Collapse>
        </div>

        {compareSel.length > 0 && (
          <div className="hist-comparebar">
            <GitCompareArrows size={13} />
            <span className="hist-comparebar__pick mono" title={'已选：' + compareSel.join(' , ')}>
              {compareSel.length === 2
                ? `${commits.find((x) => x.sha === compareSel[0])?.shortSha ?? compareSel[0].slice(0, 7)} → ${commits.find((x) => x.sha === compareSel[1])?.shortSha ?? compareSel[1].slice(0, 7)}`
                : commits.find((x) => x.sha === compareSel[0])?.shortSha ?? compareSel[0].slice(0, 7)}
            </span>
            {compareSel.length === 2 && (
              <button type="button" className="btn btn--sm btn--primary" onClick={() => setCompare({ base: compareSel[0], head: compareSel[1], mode: 'commit' })}><GitCompareArrows size={13} /> 比较所选（2）</button>
            )}
            <span className="spacer" />
            <button type="button" className="icon-btn icon-btn--sm" onClick={() => setCompareSel([])} title="清空所选" aria-label="清空所选"><X size={13} /></button>
          </div>
        )}

        <div className="hist-list__scroll">
          {searchMode === 'content' ? (
            <div className="grep-panel">
              {grepLoading ? (
                <div className="center-load"><Spinner /> 搜索文件内容…</div>
              ) : grepError ? (
                <div className="grep-panel__err"><ErrorNextSteps error={grepError} repo={repo} compact onRetry={() => void runGrep()} /></div>
              ) : !grepResult ? (
                <EmptyState icon={<FileSearch size={22} />} title="输入关键词搜索文件内容" />
              ) : grepResult.matches.length === 0 ? (
                <EmptyState icon={<FileSearch size={22} />} title={'没有匹配「' + grepResult.query + '」的内容'} />
              ) : (
                <>
                  <div className="grep-meta">
                    <span>{grepResult.matches.length} 条匹配</span>
                    {grepResult.truncated && <span className="badge badge--amber" title="结果超过上限，仅显示前 200 条">已截断 · 前 200 条</span>}
                    <span className="spacer" />
                    <span className="muted small">{grepResult.ref ? '引用 ' + grepResult.ref : '工作区'}</span>
                  </div>
                  {grepResult.matches.slice(0, 200).map((m, i) => (
                    <button key={m.path + ':' + m.line + ':' + i} type="button" className="grep-hit" onClick={() => openGrepHit(m)} title={m.path + ':' + m.line + ' — 点击打开文件'}>
                      <span className="grep-hit__loc mono"><span className="grep-hit__path ellipsis">{m.path}</span><span className="grep-hit__line">:{m.line}</span></span>
                      <span className="grep-hit__text mono ellipsis">{m.text}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          ) : loading && commits.length === 0 ? (
            <div className="center-load"><Spinner /> 读取提交历史…</div>
          ) : commits.length === 0 ? (
            <EmptyState icon={<GitCommitHorizontal size={22} />} title="没有符合条件的提交" />
          ) : (
            <div className="hist-graph">
              {commits.map((c, i) => {
                const row = graph.rows[i];
                const isSel = selectedSha === c.sha;
                const rowH = c.refs.length > 0 ? GRAPH_ROW_REFS_H : GRAPH_ROW_H;
                const shownRefs = c.refs.length > MAX_ROW_REFS ? c.refs.slice(0, MAX_ROW_REFS) : c.refs;
                const hiddenRefs = c.refs.slice(shownRefs.length);
                return (
                  <div
                    key={c.sha}
                    className={'hist-row' + (c.refs.length > 0 ? ' has-refs' : '') + (isSel ? ' is-selected' : '')}
                    style={{ height: rowH }}
                    onClick={() => setSelectedSha(c.sha)}
                    role="button" tabIndex={0} aria-current={isSel ? 'true' : undefined}
                    onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedSha(c.sha); } }}
                  >
                    <label className="hist-row__pick" title="选择此提交用于比较（最多 2 个）" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input type="checkbox" className="diff-check" checked={compareSel.includes(c.sha)} onChange={() => toggleCompare(c.sha)} aria-label={'选择提交 ' + c.shortSha + ' 用于比较'} />
                    </label>
                    <div className="hist-row__graph" style={{ width: graphWidth, flex: '0 0 ' + graphWidth + 'px' }}>
                      <GraphCell row={row} laneCount={graph.laneCount} isHead={c.sha === headSha} selected={isSel} height={rowH} />
                    </div>
                    <div className="hist-row__body">
                      {c.refs.length > 0 && (
                        <div className="hist-row__refs">
                          {shownRefs.map((r, j) => <RefPill key={j} r={r} />)}
                          {hiddenRefs.length > 0 && (
                            <span className="ref-pill ref-pill--other hist-row__more-refs" title={hiddenRefs.map((r) => r.name).join('\n')}>+{hiddenRefs.length}</span>
                          )}
                        </div>
                      )}
                      <div className="hist-row__subject">
                        <span className="ellipsis" title={c.subject}>{c.subject}</span>
                        {c.parents.length > 1 && <span className="badge badge--purple hist-merge" title={'合并提交，父提交：' + c.parents.map((p) => p.slice(0, 7)).join(' + ')}><GitCommit size={10} /> 合并</span>}
                      </div>
                      <div className="hist-row__meta">
                        <span className="hist-row__author" title={c.author.name + (c.author.email ? ' <' + c.author.email + '>' : '')}>{c.author.name}</span>
                        <span className="hist-row__date" title={fmtDate(c.date) + ' ' + fmtClock(c.date)}>{fmtDate(c.date)}</span>
                        <span className="sha">{c.shortSha}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="hist-list__foot">
          <span className="muted small">共 {commits.length} 条{hasMore ? '（还有更多）' : ''}</span>
          <span className="spacer" />
          <button type="button" className="icon-btn icon-btn--sm" title="刷新历史" aria-label="刷新历史" onClick={() => refresh()}><RefreshCw size={13} /></button>
          {hasMore && <button type="button" className="btn btn--sm" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore && <Spinner size={12} />} 加载更多</button>}
        </div>
      </div>

      <section className="hist-detail card">
        {!selectedSha ? (
          <EmptyState icon={<GitCommit size={22} />} title="选择一个提交" />
        ) : detailLoading || !detail ? (
          <div className="center-load"><Spinner /> 读取提交详情…</div>
        ) : (
          <div className="detail-wrap panel-enter" key={detail.sha}>
            <div className="detail">
              <div className="detail__subject">{detail.subject}</div>
              {detail.body.trim() && <div className="detail__body">{detail.body.trim()}</div>}
              {detail.refs.length > 0 && <div className="detail__refs">{detail.refs.map((r, j) => <RefPill key={j} r={r} />)}</div>}
              <div className="detail__meta-grid">
                <div className="detail__meta-item"><span className="k">提交</span><span className="v mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>{detail.sha}<CopyButton text={detail.sha} label="提交 SHA" /></span></div>
                <div className="detail__meta-item"><span className="k">父提交</span><span className="v">{detail.parents.length === 0 ? '（根提交）' : detail.parents.map((p) => <span key={p} className="mono" style={{ marginRight: 8 }}>{p.slice(0, 7)}</span>)}</span></div>
                <div className="detail__meta-item"><span className="k">作者</span><span className="v">{detail.author.name} <span className="muted">&lt;{detail.author.email}&gt;</span></span></div>
                <div className="detail__meta-item"><span className="k">提交者</span><span className="v">{detail.committer.name} <span className="muted">&lt;{detail.committer.email}&gt;</span></span></div>
                <div className="detail__meta-item"><span className="k">作者时间</span><span className="v">{fmtDate(detail.date, false)} {fmtClock(detail.date)}</span></div>
                <div className="detail__meta-item"><span className="k">提交时间</span><span className="v">{fmtDate(detail.commitDate, false)} {fmtClock(detail.commitDate)}</span></div>
              </div>
              <div className="detail__stats">
                <span>{detail.stats.filesChanged} 个文件</span>
                <span className="stat-add">+{detail.stats.insertions}</span>
                <span className="stat-del">-{detail.stats.deletions}</span>
              </div>
              <div className="detail__actions">
                <label className="detail-pick" title="选择此提交用于比较（最多 2 个）">
                  <input type="checkbox" className="diff-check" checked={compareSel.includes(detail.sha)} onChange={() => toggleCompare(detail.sha)} />
                  <span>选入比较</span>
                </label>
                <button type="button" className="btn btn--sm" onClick={() => setCompare({ base: detail.sha, head: 'HEAD', mode: 'commit' })} title="比较该提交与当前 HEAD"><GitCompareArrows size={13} /> 与当前版本比较</button>
                <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => setPrompt({ kind: 'branch', sha: detail.sha })}><GitBranch size={13} /> 新建分支</button>
                <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setPrompt({ kind: 'tag', sha: detail.sha })}><Tag size={13} /> 打标签</button>
                <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void doCherryPick()} title="把该提交的更改应用到当前分支"><Layers size={13} /> 挑选提交</button>
                <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void doRevert()} title="新建一个反向提交来撤销该提交"><Undo2 size={13} /> 还原提交</button>
                <Menu
                  label="重置当前分支到该提交"
                  trigger={<><RotateCcw size={13} /> 重置到这里</>}
                  items={[
                    { label: '软重置 --soft（保留暂存区与工作区）', icon: <RotateCcw size={13} />, onClick: () => void doReset('soft') },
                    { label: '混合重置 --mixed（保留工作区）', icon: <RotateCcw size={13} />, onClick: () => void doReset('mixed') },
                    'sep',
                    { label: '硬重置 --hard（丢弃所有更改）', icon: <AlertTriangle size={13} />, danger: true, onClick: () => void doReset('hard') },
                  ]}
                />
              </div>
            </div>

            <div className="detail-tabs">
              <button type="button" className={'detail-tab' + (tab === 'files' ? ' is-active' : '')} onClick={() => setTab('files')}><FileText size={13} /> 变更文件 ({detail.files.length})</button>
              <button type="button" className={'detail-tab' + (tab === 'blame' ? ' is-active' : '')} onClick={() => setTab('blame')}><ListTree size={13} /> 行级追溯 (Blame)</button>
            </div>

            <div className="detail__body">
              {tab === 'files' && (
                <div key="files" className="panel-enter">
                  {detail.files.length === 0 ? (
                    <EmptyState icon={<FileText size={20} />} title="没有文件变更" />
                  ) : (
                    <div className="file-list">
                      {detail.files.map((f) => (
                        <button key={f.path} type="button" className={'file-item' + (fileSel === f.path ? ' is-active' : '')} onClick={() => void openFileDiff(f)} title={f.origPath ? f.origPath + ' → ' + f.path : f.path}>
                          <span className={'status-code status-code--' + f.status}>{f.status}</span>
                          <span className="file-item__path"><span className="file-item__name">{fileBase(f.path)}</span>{fileDir(f.path) && <span className="file-item__dir">{fileDir(f.path)}</span>}</span>
                          {f.binary ? <span className="badge badge--purple">二进制</span> : <StatAddDel additions={f.additions} deletions={f.deletions} />}
                        </button>
                      ))}
                    </div>
                  )}
                  {fileSel && (
                    <div className="commit-file-diff">
                      <div className="code-panel__head">
                        <span className="mono ellipsis">{fileSel}</span>
                        <span className="spacer" />
                        {showRestoreFile && (
                          <button type="button" className="btn btn--sm btn--ghost" disabled={restoringFile} onClick={() => void doRestoreFile()} title="用 HEAD 中该文件的内容覆盖工作区文件（可撤销，暂存区不变）">
                            {restoringFile ? <Spinner size={12} /> : <RotateCcw size={13} />} 恢复此文件到当前版本
                          </button>
                        )}
                        <button type="button" className="btn btn--sm btn--ghost" onClick={() => setFileHistory(fileSel)} title="查看该文件的提交历史"><History size={13} /> 历史</button>
                        <button type="button" className="icon-btn icon-btn--sm" title="关闭文件差异" aria-label="关闭文件差异" onClick={() => { setFileSel(null); setFileReq(null); }}><X size={13} /></button>
                      </div>
                      {fileDiffLoading ? <div className="center-load"><Spinner /> 正在读取文件差异…</div>
                        : fileDiff ? (
                          <DiffView
                            unified={fileDiff.unified}
                            binary={fileDiff.binary}
                            image={{
                              repo,
                              oldSha: selCommitFile?.status === 'A' ? null : (detail.parents[0] ?? null),
                              newSha: detail.sha,
                              path: fileSel,
                              oldPath: selCommitFile?.origPath ?? null,
                              binary: fileDiff.binary,
                              deleted: selCommitFile?.status === 'D',
                            }}
                          />
                        ) : <div className="diff-empty">无法读取该文件的差异。</div>}
                    </div>
                  )}
                </div>
              )}

              {tab === 'blame' && (
                <div key="blame" className="blame-wrap panel-enter">
                  <div className="inline-form" style={{ marginBottom: 10 }}>
                    <input className="input input--sm input--mono" style={{ flex: 1, minWidth: 160 }} placeholder="文件路径" value={blamePath} onChange={(e) => setBlamePath(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void doBlame(); }} aria-label="追溯的文件路径" />
                    <button type="button" className="btn btn--sm btn--primary" onClick={() => void doBlame()} disabled={blameLoading || !blamePath.trim()}>{blameLoading ? <Spinner size={12} /> : <Eye size={13} />} 追溯</button>
                  </div>
                  {blameLoading ? <div className="center-load"><Spinner /> 正在逐行追溯…</div>
                    : !blame ? null
                      : blame.length === 0 ? <div className="diff-empty">该文件在此提交中为空，没有可追溯的行。</div>
                        : (
                          <>
                          <VirtualList
                            items={blame.slice(0, blameVisible)}
                            rowHeight={22}
                            overscan={8}
                            className="blame"
                            ariaLabel="行级追溯"
                            getKey={(l) => l.line}
                            renderItem={(l) => (
                              <div className="blame__row">
                                <span className="blame__no">{l.line}</span>
                                <span className="blame__sha mono" title={l.sha + ' · ' + l.summary}>{l.shortSha}</span>
                                <span className="blame__author" title={l.summary}>{l.author}</span>
                                <span className="blame__date">{fmtDate(l.date)}</span>
                                <span className="blame__text mono">{l.text}</span>
                              </div>
                            )}
                          />
                          {(blame.length > blameVisible || blameHasMore) && (
                            <div className="blame-more">
                              <span>已显示 {Math.min(blameVisible, blame.length)} 行{blameHasMore ? '（还有更多）' : ''}</span>
                              <button type="button" className="btn btn--sm" onClick={() => void loadMoreBlame(false)} disabled={blameMoreLoading}>{blameMoreLoading && <Spinner size={12} />} 再显示 500 行</button>
                              <button type="button" className="btn btn--sm btn--ghost" onClick={() => void loadMoreBlame(true)} disabled={blameMoreLoading}>全部显示</button>
                            </div>
                          )}
                          </>
                        )}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {compare && (
        <ComparePanel
          repo={repo}
          base={compare.base}
          head={compare.head}
          mode={compare.mode}
          onClose={() => setCompare(null)}
          onDone={() => refresh()}
        />
      )}
      {fileHistory && (
        <FileHistoryModal
          repo={repo}
          path={fileHistory}
          onClose={() => setFileHistory(null)}
          onRefresh={() => refresh()}
        />
      )}

      {prompt && prompt.kind === 'branch' && (
        <PromptModal
          title={'在提交 ' + prompt.sha.slice(0, 7) + ' 上创建分支'}
          label="分支名称"
          placeholder="例如 feature/login"
          confirmLabel="创建分支"
          validate={(v) => (!v ? '名称不能为空' : /\s/.test(v) ? '名称不能包含空白字符' : null)}
          onSubmit={submitPrompt}
          onClose={() => setPrompt(null)}
        />
      )}
      {prompt && prompt.kind === 'tag' && (
        <TagCommitModal
          sha={prompt.sha}
          onClose={() => setPrompt(null)}
          onCreate={async (name, message) => {
            const res = await api.createTag(repo, { name, target: prompt.sha, message: message.trim() || undefined });
            toast.success('已创建' + (message.trim() ? '附注' : '轻量') + '标签 ' + name, res.message || undefined);
            setPrompt(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

function TagCommitModal({ sha, onClose, onCreate }: { sha: string; onClose: () => void; onCreate: (name: string, message: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const annotated = message.trim().length > 0;
  const submit = async () => {
    const n = name.trim();
    if (!n) { setError('请输入标签名称'); return; }
    if (/\s/.test(n)) { setError('标签名称不能包含空白字符'); return; }
    setBusy(true);
    setError(null);
    try {
      await onCreate(n, message);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={'在提交 ' + sha.slice(0, 7) + ' 上创建标签'} icon={<Tag size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner size={13} />} 创建标签</button></>}>
      <div className="form-col">
        <div className="field">
          <label className="field__label" htmlFor="hist-tag-name">标签名称</label>
          <input id="hist-tag-name" className="input input--mono" autoFocus placeholder="例如 v1.0.0" value={name} onChange={(e) => { setName(e.target.value); setError(null); }} onKeyDown={(e) => { if (e.key === 'Enter' && !annotated) void submit(); }} disabled={busy} />
        </div>
        <div className="field">
          <label className="field__label" htmlFor="hist-tag-message">标签说明（可选）</label>
          <textarea id="hist-tag-message" className="textarea" rows={3} placeholder="留空 = 轻量标签；填写后 = 附注标签（git tag -a -m）" value={message} onChange={(e) => { setMessage(e.target.value); setError(null); }} disabled={busy} />
        </div>
        {error && <div className="warn-box warn-box--red" style={{ fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}
