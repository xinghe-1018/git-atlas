import { useEffect, useMemo, useRef, useState } from 'react';
import {
  GitCommitHorizontal, Search, ChevronDown, RotateCcw, Undo2, GitBranch, Tag,
  RefreshCw, X, FileText, GitCommit, AlertTriangle, Layers, ListTree, Eye,
} from 'lucide-react';
import type { CommitDetail, CommitFile, LogResult, BlameLine } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { layoutGraph } from '../lib/graph';
import { GraphCell, GRAPH_ROW_H } from '../components/CommitGraph';
import { DiffView } from '../components/DiffView';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { Collapse, RefPill, CopyButton, StatAddDel, Spinner, EmptyState } from '../components/ui';
import { relTime, fmtDate, fmtClock, fileBase, fileDir } from '../lib/format';

const PAGE = 60;

interface Filters { ref: string; search: string; author: string; path: string }
const EMPTY_FILTERS: Filters = { ref: 'all', search: '', author: '', path: '' };

export default function HistoryView({ repo, info, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();

  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [showMore, setShowMore] = useState(false);

  const [log, setLog] = useState<LogResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const selectedShaRef = useRef<string | null>(null);
  selectedShaRef.current = selectedSha;

  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [tab, setTab] = useState<'files' | 'blame'>('files');
  const [fileSel, setFileSel] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<{ path: string; unified: string; binary: boolean } | null>(null);
  const [fileDiffLoading, setFileDiffLoading] = useState(false);

  const [blamePath, setBlamePath] = useState('');
  const blamePathRef = useRef('');
  blamePathRef.current = blamePath;
  const [blame, setBlame] = useState<BlameLine[] | null>(null);
  const [blameLoading, setBlameLoading] = useState(false);
  const [blameVisible, setBlameVisible] = useState(300);
  const [blameHasMore, setBlameHasMore] = useState(false);
  const [blameMoreLoading, setBlameMoreLoading] = useState(false);

  const [prompt, setPrompt] = useState<null | { kind: 'branch' | 'tag'; sha: string }>(null);
  const [busy, setBusy] = useState(false);

  // Load the commit page whenever filters or repo state change.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.log(repo, {
      limit: PAGE,
      ref: filters.ref === 'all' ? undefined : filters.ref,
      search: filters.search || undefined,
      author: filters.author || undefined,
      path: filters.path || undefined,
    })
      .then((res) => {
        if (cancelled) return;
        setLog(res);
        const first = res.commits[0]?.sha ?? null;
        const prev = selectedShaRef.current;
        if (!prev) {
          setSelectedSha(first);
        } else if (prev !== first && !res.commits.some((c) => c.sha === prev)) {
          // 轮询的首页/筛选结果可能不含已选提交；确认它确实消失（被重写/清理）后才改选。
          void api.commitDetail(repo, prev)
            .then(() => { /* 提交仍在（可能在后续分页），保留选中。 */ })
            .catch(() => {
              if (cancelled) return;
              setSelectedSha((cur) => (cur === prev ? first : cur));
            });
        }
      })
      .catch((e) => { if (!cancelled) { setLog({ commits: [], hasMore: false, headSha: null }); toast.error('读取提交历史失败', errorDetail(e) || errorText(e)); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [repo, revision, filters, toast]);

  const commits = log?.commits ?? [];
  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const headSha = log?.headSha ?? info.headSha;

  const loadMore = async () => {
    if (!log || loadingMore) return;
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
      setLog({ commits: [...commits, ...res.commits], hasMore: res.hasMore, headSha: res.headSha });
    } catch (e) {
      toast.error('加载更多提交失败', errorDetail(e) || errorText(e));
    } finally {
      setLoadingMore(false);
    }
  };

  // Load details of the selected commit.
  const detailShaRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedSha) {
      detailShaRef.current = null;
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    const selectionChanged = detailShaRef.current !== selectedSha;
    detailShaRef.current = selectedSha;
    let cancelled = false;
    if (selectionChanged) {
      setDetailLoading(true);
      setDetail(null);
      setFileSel(null);
      setFileDiff(null);
      setFileDiffLoading(false);
      setBlame(null);
      setBlamePath('');
    }
    api.commitDetail(repo, selectedSha)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        if (selectionChanged) {
          setFileSel(null);
          setFileDiff(null);
          setBlame(null);
          const first = d.files.find((f) => f.status !== 'D');
          setBlamePath(first ? first.path : '');
        } else {
          // revision 刷新只更新详情，保留文件选择、文件差异与行级追溯；目标不存在时才回落。
          setFileSel((prev) => (prev && d.files.some((f) => f.path === prev) ? prev : null));
          setFileDiff((prev) => (prev && d.files.some((f) => f.path === prev.path) ? prev : null));
          setBlamePath((prev) => {
            if (prev && d.files.some((f) => f.path === prev)) return prev;
            const first = d.files.find((f) => f.status !== 'D');
            return first ? first.path : '';
          });
          if (!blamePathRef.current || !d.files.some((f) => f.path === blamePathRef.current)) setBlame(null);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        if (selectionChanged) {
          setDetail(null);
          toast.error('读取提交详情失败', errorDetail(e) || errorText(e));
        }
      })
      .finally(() => { if (!cancelled) setDetailLoading(false); });
    return () => { cancelled = true; };
  }, [repo, selectedSha, revision, toast]);

  const applyDraft = () => setFilters({ ...draft, search: draft.search.trim(), author: draft.author.trim(), path: draft.path.trim() });
  const resetFilters = () => { setDraft(EMPTY_FILTERS); setFilters(EMPTY_FILTERS); };
  const activeFilterCount = (filters.search ? 1 : 0) + (filters.author ? 1 : 0) + (filters.path ? 1 : 0) + (filters.ref !== 'all' ? 1 : 0);

  const openFileDiff = async (f: CommitFile) => {
    if (!detail) return;
    setFileSel(f.path);
    setFileDiff(null);
    setFileDiffLoading(true);
    try {
      const d = await api.fileDiff(repo, detail.sha, f.path);
      setFileDiff(d);
    } catch (e) {
      toast.error('读取文件差异失败', errorDetail(e) || errorText(e));
    } finally {
      setFileDiffLoading(false);
    }
  };

  const doBlame = async () => {
    if (!blamePath.trim() || !selectedSha) return;
    setBlameLoading(true);
    setBlame(null);
    setBlameVisible(300);
    try {
      // 只取首窗（300 行），其余按需续读；避免 5k 行文件一次加载整份 blame。
      const res = await api.blame(repo, blamePath.trim(), selectedSha, { offset: 0, limit: 300 });
      setBlame(res.lines);
      setBlameHasMore(!!res.hasMore);
    } catch (e) {
      toast.error('行级追溯失败', errorDetail(e) || errorText(e));
    } finally {
      setBlameLoading(false);
    }
  };

  const loadMoreBlame = async (all = false) => {
    if (!blame || !selectedSha || blameMoreLoading) return;
    setBlameMoreLoading(true);
    try {
      const res = all
        ? await api.blame(repo, blamePath.trim(), selectedSha)
        : await api.blame(repo, blamePath.trim(), selectedSha, { offset: blame.length, limit: 500 });
      setBlame((prev) => all ? res.lines : [...(prev ?? []), ...res.lines]);
      setBlameHasMore(all ? false : !!res.hasMore);
      setBlameVisible(all ? res.lines.length : (n) => n + 500);
    } catch (e) {
      toast.error('行级追溯失败', errorDetail(e) || errorText(e));
    } finally {
      setBlameMoreLoading(false);
    }
  };

  const runGitOp = async (fn: () => Promise<{ ok: boolean; conflicted?: boolean; output: string; message?: string }>, okTitle: string, failTitle: string) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res.conflicted) {
        toast.info(okTitle + ' — 出现冲突', '请前往「冲突解决」处理冲突后继续。');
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
        ? '将把当前分支移动到该提交，并丢弃工作区与暂存区的全部更改（' + label + '）。此操作不可撤销。'
        : '将把当前分支移动到该提交，' + (mode === 'soft' ? '暂存区与工作区保持不变。' : '暂存区被清空，工作区更改保留。'),
      confirmLabel: '执行' + label,
      danger: mode === 'hard',
    });
    if (!ok) return;
    await runGitOp(() => api.reset(repo, detail.sha, mode), '已重置到 ' + detail.shortSha + '（' + mode + '）', '重置失败');
  };

  const doRevert = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: '还原提交 ' + detail.shortSha,
      message: '将创建一个新提交来反向撤销该提交的更改（git revert）。若与当前代码冲突，需要在冲突解决页处理。',
      confirmLabel: '还原提交',
    });
    if (!ok) return;
    await runGitOp(() => api.revert(repo, detail.sha), '已还原提交 ' + detail.shortSha, '还原失败');
  };

  const doCherryPick = async () => {
    if (!detail) return;
    const ok = await confirm({
      title: '挑选提交 ' + detail.shortSha,
      message: '将把该提交的更改应用到当前分支（git cherry-pick）。若与当前代码冲突，需要在冲突解决页处理。',
      confirmLabel: '挑选到当前分支',
    });
    if (!ok) return;
    await runGitOp(() => api.cherryPick(repo, detail.sha), '已挑选提交 ' + detail.shortSha, '挑选提交失败');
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

  return (
    <div className="history">
      <div className="hist-list card">
        <div className="hist-filters">
          <div className="hist-filters__row">
            <div className="search-box" style={{ flex: 1, minWidth: 170 }}>
              <Search size={14} />
              <input className="input input--sm" placeholder="搜索提交信息…" value={draft.search}
                onChange={(e) => setDraft((d) => ({ ...d, search: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter') applyDraft(); }} aria-label="搜索提交信息" />
            </div>
            <div className="select-wrap" style={{ width: 150 }}>
              <select className="select select--sm" value={draft.ref} onChange={(e) => { const ref = e.target.value; setDraft((d) => ({ ...d, ref })); setFilters((f) => ({ ...f, ref })); }} aria-label="按引用筛选">
                <option value="all">所有引用</option>
                {info.branch && <option value={info.branch}>当前分支 · {info.branch}</option>}
                {(info.branchNames ?? []).filter((b) => b !== info.branch).map((b) => <option key={b} value={b}>分支 · {b}</option>)}
                {(info.tagNames ?? []).map((t) => <option key={t} value={t}>标签 · {t}</option>)}
              </select>
            </div>
            <button type="button" className="btn btn--sm btn--primary" onClick={applyDraft}><Search size={13} /> 查询</button>
            {activeFilterCount > 0 && <button type="button" className="btn btn--sm btn--ghost" onClick={resetFilters} title="清空筛选"><X size={13} /> 清空</button>}
            <button type="button" className={'btn btn--sm btn--ghost' + (showMore ? ' is-active' : '')} onClick={() => setShowMore((s) => !s)} title="更多筛选条件">
              更多 <ChevronDown size={13} className={'chev' + (showMore ? ' is-open' : '')} />
            </button>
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

        <div className="hist-list__scroll">
          {loading && commits.length === 0 ? (
            <div className="center-load"><Spinner /> 读取提交历史…</div>
          ) : commits.length === 0 ? (
            <EmptyState icon={<GitCommitHorizontal size={22} />} title="没有符合条件的提交" />
          ) : (
            <div className="hist-graph">
              {commits.map((c, i) => {
                const row = graph.rows[i];
                const prevDate = i > 0 ? commits[i - 1].date : null;
                const showDate = c.date && (!prevDate || fmtDate(c.date) !== fmtDate(prevDate));
                return (
                  <div key={c.sha}>
                    {showDate && <div className="hist-date-sep"><span>{fmtDate(c.date)}</span></div>}
                    <div
                      className={'hist-row' + (selectedSha === c.sha ? ' is-selected' : '')}
                      style={{ minHeight: GRAPH_ROW_H }}
                      onClick={() => setSelectedSha(c.sha)}
                      role="button" tabIndex={0}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedSha(c.sha); } }}
                    >
                      <div className="hist-row__graph" style={{ width: graphWidth, flex: '0 0 ' + graphWidth + 'px' }}>
                        <GraphCell row={row} laneCount={graph.laneCount} isHead={c.sha === headSha} selected={selectedSha === c.sha} />
                      </div>
                      <div className="hist-row__body">
                        <div className="hist-row__top">
                          <div className="hist-row__subject" title={c.subject}>
                            {c.refs.length > 0 && <span className="hist-row__refs">{c.refs.map((r, j) => <RefPill key={j} r={r} />)}</span>}
                            <span className="ellipsis">{c.subject}</span>
                          </div>
                        </div>
                        <div className="hist-row__meta">
                          <span className="hist-row__author" title={c.author.email}>{c.author.name}</span>
                          <span className="hist-row__date" title={fmtDate(c.date) + ' ' + fmtClock(c.date)}>{relTime(c.date)}</span>
                          <span className="sha">{c.shortSha}</span>
                          {c.parents.length > 1 && <span className="badge badge--purple" title={'合并提交，父提交：' + c.parents.map((p) => p.slice(0, 7)).join(' + ')}><GitCommit size={10} /> 合并</span>}
                          {selectedSha === c.sha && <span className="badge badge--muted badge-pop">已选中</span>}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="hist-list__foot">
          <span className="muted small">共 {commits.length} 条{log?.hasMore ? '（还有更多）' : ''}</span>
          <span className="spacer" />
          <button type="button" className="icon-btn icon-btn--sm" title="刷新历史" onClick={() => refresh()}><RefreshCw size={13} /></button>
          {log?.hasMore && <button type="button" className="btn btn--sm" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore && <Spinner size={12} />} 加载更多</button>}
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
                <div className="detail__meta-item"><span className="k">作者时间</span><span className="v">{fmtDate(detail.date)} {fmtClock(detail.date)}</span></div>
                <div className="detail__meta-item"><span className="k">提交时间</span><span className="v">{fmtDate(detail.commitDate)} {fmtClock(detail.commitDate)}</span></div>
              </div>
              <div className="detail__stats">
                <span>{detail.stats.filesChanged} 个文件</span>
                <span className="stat-add">+{detail.stats.insertions}</span>
                <span className="stat-del">-{detail.stats.deletions}</span>
              </div>
              <div className="detail__actions">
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
                        <button type="button" className="icon-btn icon-btn--sm" title="关闭文件差异" onClick={() => { setFileSel(null); setFileDiff(null); }}><X size={13} /></button>
                      </div>
                      {fileDiffLoading ? <div className="center-load"><Spinner /> 正在读取文件差异…</div>
                        : fileDiff ? <DiffView unified={fileDiff.unified} binary={fileDiff.binary} />
                          : <div className="diff-empty">无法读取该文件的差异。</div>}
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
                          <div className="blame">
                            {blame.slice(0, blameVisible).map((l) => (
                              <div key={l.line} className="blame__row">
                                <span className="blame__no">{l.line}</span>
                                <span className="blame__sha mono" title={l.sha + ' · ' + l.summary}>{l.shortSha}</span>
                                <span className="blame__author" title={l.summary}>{l.author}</span>
                                <span className="blame__date">{fmtDate(l.date)}</span>
                                <span className="blame__text mono">{l.text}</span>
                              </div>
                            ))}
                          </div>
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
