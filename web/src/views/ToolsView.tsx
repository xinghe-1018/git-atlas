import { useEffect, useMemo, useRef, useState } from 'react';
import {
  GitMerge, GitBranch, FolderGit2, Package, Search, Eraser, History, ArrowUp, ArrowDown, Trash2,
  Plus, RefreshCw, Play, AlertTriangle, CheckCircle2, Copy, RotateCcw, SkipForward, FolderPlus,
  Download, Link2, GitCommit, ListTree, Info, X,
} from 'lucide-react';
import type {
  RebasePlanCommit, RebaseStep, WorktreeInfo, SubmoduleInfo, BisectState, BisectLogEntry, CleanPreview, ReflogEntry,
} from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { EmptyState, Spinner } from '../components/ui';
import { fmtDate, fmtClock, relTime, copyText } from '../lib/format';
import { clearRebaseDraft, loadRebaseDraft, saveRebaseDraft } from '../lib/drafts';

type ToolTab = 'rebase' | 'worktrees' | 'submodules' | 'bisect' | 'clean' | 'reflog';

export default function ToolsView(props: ViewProps) {
  const [tab, setTab] = useState<ToolTab>('rebase');
  const tabs: { key: ToolTab; label: string; icon: React.ReactNode }[] = [
    { key: 'rebase', label: '交互式变基', icon: <ListTree size={14} /> },
    { key: 'worktrees', label: '工作树', icon: <FolderGit2 size={14} /> },
    { key: 'submodules', label: '子模块', icon: <Package size={14} /> },
    { key: 'bisect', label: '二分调试', icon: <Search size={14} /> },
    { key: 'clean', label: '清理未跟踪', icon: <Eraser size={14} /> },
    { key: 'reflog', label: '引用日志', icon: <History size={14} /> },
  ];
  return (
    <div className="view-stack">
      <div className="subnav" role="tablist" aria-label="高级工具分类">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={'subnav__btn' + (tab === t.key ? ' is-active' : '')} onClick={() => setTab(t.key)}>
            {t.icon} {t.label}
          </button>
        ))}
      </div>
      <div className="panel-enter">
        <div style={{ display: tab === 'rebase' ? undefined : 'none' }}>
          <RebasePanel {...props} />
        </div>
        {tab === 'worktrees' && <WorktreesPanel {...props} />}
        {tab === 'submodules' && <SubmodulesPanel {...props} />}
        {tab === 'bisect' && <BisectPanel {...props} />}
        {tab === 'clean' && <CleanPanel {...props} />}
        {tab === 'reflog' && <ReflogPanel {...props} />}
      </div>
    </div>
  );
}

/* ============================ 交互式变基 ============================ */

const ACTION_LABEL: Record<RebaseStep['action'], string> = {
  pick: 'pick · 保留',
  reword: 'reword · 改提交信息',
  squash: 'squash · 合并到上一个并保留信息',
  fixup: 'fixup · 合并到上一个并丢弃信息',
  drop: 'drop · 丢弃提交',
};

function commitDefaultMessage(c: RebasePlanCommit | undefined): string {
  if (!c) return '';
  const body = (c.body || '').trim();
  return body ? c.subject + '\n\n' + body : c.subject;
}

function planModified(steps: RebaseStep[], messages: Record<string, string>, commits: RebasePlanCommit[] | null): boolean {
  if (Object.keys(messages).length > 0) return true;
  if (steps.some((s) => s.action !== 'pick')) return true;
  if (commits && steps.length === commits.length) {
    return steps.some((s, i) => s.sha !== commits[i].sha);
  }
  return false;
}

function RebasePanel({ repo, revision, refresh, navigate }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  // 留空表示让后端自动选基准（优先上游分叉点，其次 main/master 的 merge-base）。
  const [base, setBase] = useState('');
  const [commits, setCommits] = useState<RebasePlanCommit[] | null>(null);
  const [steps, setSteps] = useState<RebaseStep[]>([]);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);
  const planRef = useRef<{ commits: RebasePlanCommit[] | null; steps: RebaseStep[]; messages: Record<string, string> }>({ commits: null, steps: [], messages: {} });
  planRef.current = { commits, steps, messages };
  const loadedBaseRef = useRef<string | null>(null);
  const planReadyRef = useRef(false);
  const loadingRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const revisionRef = useRef<number | null>(null);

  const loadPlan = async (b: string) => {
    const v = b.trim();
    loadingRef.current = true;
    refreshSeqRef.current += 1;
    planReadyRef.current = false;
    loadedBaseRef.current = null;
    clearRebaseDraft(repo);
    setLoading(true); setError(null); setOutput(null);
    planRef.current = { commits: null, steps: [], messages: {} };
    setCommits(null); setSteps([]); setMessages({});
    try {
      const res = await api.rebasePlan(repo, v);
      loadedBaseRef.current = res.base;
      planReadyRef.current = true;
      const nextSteps = res.commits.map((c) => ({ action: 'pick' as const, sha: c.sha }));
      planRef.current = { commits: res.commits, steps: nextSteps, messages: {} };
      setCommits(res.commits);
      setSteps(nextSteps);
      setMessages({});
      setBase(res.base);
    } catch (e) {
      planRef.current = { commits: null, steps: [], messages: {} };
      setCommits(null);
      setSteps([]);
      setMessages({});
      setError(errorDetail(e) || errorText(e));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  };

  // 轮询 / revision 刷新只更新提交元数据：有未执行的计划时保留重排、动作与 reword 文案，不重置。
  const refreshPlan = async (b: string) => {
    if (loadingRef.current) return;
    const seq = ++refreshSeqRef.current;
    try {
      const res = await api.rebasePlan(repo, b);
      if (seq !== refreshSeqRef.current) return;
      // 在 await 之后读取最新计划，避免刷新请求期间用户的编辑被旧快照覆盖。
      const cur = planRef.current;
      const modified = planModified(cur.steps, cur.messages, cur.commits);
      let nextSteps: RebaseStep[];
      let nextMessages: Record<string, string>;
      if (modified) {
        const serverShas = new Set(res.commits.map((c) => c.sha));
        const kept = cur.steps.filter((s) => serverShas.has(s.sha));
        const keptShas = new Set(kept.map((s) => s.sha));
        const added = res.commits.filter((c) => !keptShas.has(c.sha)).map((c) => ({ action: 'pick' as const, sha: c.sha }));
        nextSteps = [...added, ...kept];
        nextMessages = {};
        for (const [sha, msg] of Object.entries(cur.messages)) {
          if (serverShas.has(sha)) nextMessages[sha] = msg;
        }
      } else {
        nextSteps = res.commits.map((c) => ({ action: 'pick' as const, sha: c.sha }));
        nextMessages = {};
      }
      loadedBaseRef.current = res.base || b;
      planReadyRef.current = true;
      planRef.current = { commits: res.commits, steps: nextSteps, messages: nextMessages };
      setCommits(res.commits);
      setSteps(nextSteps);
      setMessages(nextMessages);
    } catch {
      // 后台刷新失败时保留当前计划，不打断已有编辑。
    }
  };

  useEffect(() => {
    const draft = loadRebaseDraft(repo);
    if (draft) {
      loadedBaseRef.current = draft.base;
      planReadyRef.current = true;
      planRef.current = { commits: draft.commits, steps: draft.steps, messages: draft.messages };
      setBase(draft.base);
      setCommits(draft.commits);
      setSteps(draft.steps);
      setMessages(draft.messages);
      void refreshPlan(draft.base);
    } else {
      void loadPlan('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo]);

  useEffect(() => {
    if (revisionRef.current === null) { revisionRef.current = revision; return; }
    if (revisionRef.current === revision) return;
    revisionRef.current = revision;
    if (loadedBaseRef.current !== null) void refreshPlan(loadedBaseRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, revision]);

  useEffect(() => {
    if (!planReadyRef.current || commits === null || loadedBaseRef.current === null) return;
    saveRebaseDraft(repo, { base: loadedBaseRef.current, commits, steps, messages });
  }, [repo, commits, steps, messages]);

  const bySha = useMemo(() => {
    const m = new Map<string, RebasePlanCommit>();
    (commits || []).forEach((c) => m.set(c.sha, c));
    return m;
  }, [commits]);

  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= steps.length) return;
    setSteps((prev) => {
      const next = prev.slice();
      const tmp = next[i]; next[i] = next[j]; next[j] = tmp;
      return next;
    });
  };
  const setAction = (i: number, action: RebaseStep['action']) => {
    setSteps((prev) => prev.map((s, idx) => (idx === i ? { ...s, action } : s)));
  };
  const resetPlan = () => {
    const nextSteps = (commits || []).map((c) => ({ action: 'pick' as const, sha: c.sha }));
    planRef.current = { commits, steps: nextSteps, messages: {} };
    setSteps(nextSteps);
    setMessages({});
    setOutput(null);
  };

  const effectiveMessage = (s: RebaseStep): string => {
    if (messages[s.sha] !== undefined) return messages[s.sha];
    return commitDefaultMessage(bySha.get(s.sha));
  };

  const todoText = steps.map((s) => {
    const c = bySha.get(s.sha);
    const subj = s.action === 'reword' ? (effectiveMessage(s) || '').split('\n')[0] : (c?.subject || '');
    return s.action + ' ' + (c?.shortSha || s.sha.slice(0, 7)) + ' ' + subj;
  }).join('\n');

  const execute = async () => {
    if (busy || !commits) return;
    const active = steps.filter((s) => s.action !== 'drop');
    if (active.length === 0) { toast.error('不能丢弃全部提交', '至少保留一个 pick 步骤。'); return; }
    const first = steps.find((s) => s.action !== 'drop');
    if (first && (first.action === 'squash' || first.action === 'fixup')) {
      toast.error('计划无效', '第一条有效步骤不能是 squash 或 fixup，它需要合并到上一条提交。');
      return;
    }
    for (const s of steps) {
      if (s.action === 'reword' && !effectiveMessage(s).trim()) {
        toast.error('reword 需要非空的提交信息', '请为要改写信息的提交填写新的提交说明。');
        return;
      }
    }
    const payload: RebaseStep[] = steps.map((s) => (s.action === 'reword' ? { action: 'reword', sha: s.sha, message: effectiveMessage(s).trim() } : { action: s.action, sha: s.sha }));
    const ok = await confirm({
      title: '执行交互式变基',
      message: '将按当前计划重写 ' + base + ' 之后的 ' + steps.length + ' 个提交（pick ' + steps.filter((s) => s.action === 'pick').length + ' / reword ' + steps.filter((s) => s.action === 'reword').length + ' / squash ' + steps.filter((s) => s.action === 'squash').length + ' / fixup ' + steps.filter((s) => s.action === 'fixup').length + ' / drop ' + steps.filter((s) => s.action === 'drop').length + '）。重写历史会改变提交 SHA；如果这些提交已经推送过，之后推送需要 --force-with-lease。遇到冲突时可以到「冲突解决」继续或中止。',
      confirmLabel: '执行变基',
      danger: true,
    });
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      const res = await api.rebaseInteractive(repo, base, payload);
      if (res.conflicted) {
        setOutput(res.output || res.message || null);
        clearRebaseDraft(repo);
        planReadyRef.current = false;
        loadedBaseRef.current = null;
        refreshSeqRef.current += 1;
        planRef.current = { commits: null, steps: [], messages: {} };
        setCommits(null);
        setSteps([]);
        setMessages({});
        toast.info('变基过程中遇到冲突', '请前往「冲突解决」解决冲突后继续（或中止）变基。');
        refresh();
        navigate('conflicts');
        return;
      }
      setOutput(res.output || res.message || '交互式变基完成。');
      toast.success('交互式变基完成', res.message || undefined);
      refresh();
      void loadPlan(base);
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg);
      toast.error('交互式变基失败', msg);
    } finally {
      setBusy(false);
    }
  };

  const dirty = planModified(steps, messages, commits);

  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div className="card__title"><ListTree size={15} /> 选择变基基准（base）</div>
        </div>
        <div style={{ padding: '0 14px 14px' }}>
          <div className="inline-form">
            <div className="field" style={{ maxWidth: 340 }}>
              <label htmlFor="rebase-base">基准提交（base）</label>
              <input id="rebase-base" className="input input--sm mono" value={base} onChange={(e) => setBase(e.target.value)} placeholder="留空自动选择 · 或 HEAD~3 / main / 提交 SHA"
                onKeyDown={(e) => { if (e.key === 'Enter') void loadPlan(base); }} disabled={loading || busy} />
            </div>
            <button type="button" className="btn btn--sm btn--primary" disabled={loading || busy} onClick={() => void loadPlan(base)}>
              {loading ? <Spinner size={13} /> : <RefreshCw size={13} />} 读取提交计划
            </button>
            <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
              {['HEAD~1', 'HEAD~2', 'HEAD~3', 'HEAD~5'].map((p) => (
                <button key={p} type="button" className="btn btn--sm btn--ghost mono" disabled={loading || busy} onClick={() => { setBase(p); void loadPlan(p); }}>{p}</button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div className="warn-box warn-box--red" role="alert"><AlertTriangle size={14} /><div><strong>无法读取变基计划</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>
      )}

      {loading && commits === null ? (
        <div className="card"><div className="center-load"><Spinner /> 读取变基计划…</div></div>
      ) : commits !== null && commits.length === 0 ? (
        <div className="card"><EmptyState icon={<GitMerge size={22} />} title="没有可重排的提交" /></div>
      ) : commits !== null && commits.length > 0 ? (
        <>
          <div className="card">
            <div className="card__head">
              <div className="card__title"><GitCommit size={15} /> 提交计划 <span className="badge badge--muted">{steps.length} 个提交</span></div>
              <button type="button" className="btn btn--sm" disabled={!dirty || busy} onClick={resetPlan} title="把所有步骤恢复为 pick 与原始顺序"><RotateCcw size={13} /> 重置计划</button>
            </div>
            <div>
              {steps.map((s, i) => {
                const c = bySha.get(s.sha);
                return (
                  <div key={s.sha} className={'rebase-row' + (s.action === 'drop' ? ' is-drop' : '')}>
                    <div className="rebase-row__idx">{i + 1}</div>
                    <select className="select select--sm rebase-action" value={s.action} aria-label={'提交 ' + (c?.shortSha || '') + ' 的动作'} disabled={busy}
                      onChange={(e) => setAction(i, e.target.value as RebaseStep['action'])}>
                      {(Object.keys(ACTION_LABEL) as RebaseStep['action'][]).map((a) => <option key={a} value={a}>{ACTION_LABEL[a].split(' · ')[0]} · {ACTION_LABEL[a].split(' · ')[1]}</option>)}
                    </select>
                    <div className="rebase-row__main">
                      {s.action === 'reword' ? (
                        <input className="input input--sm mono" value={effectiveMessage(s)} onChange={(e) => setMessages((m) => ({ ...m, [s.sha]: e.target.value }))}
                          placeholder="新的提交信息（第一行是标题）" aria-label="改写后的提交信息" disabled={busy} />
                      ) : (
                        <div className="rebase-row__subject" title={c?.subject}>{c?.subject || '（未知提交）'}</div>
                      )}
                      <div className="rebase-row__meta">
                        <span className="sha">{c?.shortSha}</span>
                        <span>{c?.author}</span>
                        <span>{c ? fmtDate(c.date) : ''}</span>
                      </div>
                    </div>
                    <div className="rebase-row__actions">
                <button type="button" className="icon-btn icon-btn--sm" title="上移" aria-label="上移提交" disabled={i === 0 || busy} onClick={() => move(i, -1)}><ArrowUp size={13} /></button>
                <button type="button" className="icon-btn icon-btn--sm" title="下移" aria-label="下移提交" disabled={i === steps.length - 1 || busy} onClick={() => move(i, 1)}><ArrowDown size={13} /></button>
                <button type="button" className="icon-btn icon-btn--sm icon-btn--danger" title="丢弃该提交（drop）" aria-label="丢弃该提交" disabled={s.action === 'drop' || busy} onClick={() => setAction(i, 'drop')}><Trash2 size={13} /></button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="card">
            <div className="card__head">
              <div className="card__title"><Play size={15} /> 计划预览（等价 todo 列表）</div>
              <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => void execute()}>
                {busy ? <Spinner size={13} /> : <Play size={13} />} 执行交互式变基
              </button>
            </div>
            <div style={{ padding: '0 14px 14px' }}>
              <pre className="output-box" style={{ maxHeight: 180 }}>{todoText}</pre>
            </div>
          </div>
        </>
      ) : null}

      {output && (
        <div className="card">
          <div className="card__head"><div className="card__title"><CheckCircle2 size={15} /> 上次执行输出</div></div>
          <div style={{ padding: '0 14px 14px' }}><pre className="output-box">{output}</pre></div>
        </div>
      )}
    </div>
  );
}

/* ============================ 工作树 ============================ */

function WorktreesPanel({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [list, setList] = useState<WorktreeInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [mode, setMode] = useState<'new' | 'existing' | 'detach'>('new');
  const [refInput, setRefInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastOutput, setLastOutput] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.worktrees(repo);
      setList(res.worktrees);
    } catch (e) {
      toast.error('读取工作树列表失败', errorDetail(e) || errorText(e));
      setList([]);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const add = async () => {
    const p = pathInput.trim();
    if (!p) { toast.error('请填写工作树目录路径', '可以使用绝对路径，或相对仓库根目录的路径（如 ../wt-feature）。'); return; }
    if (mode !== 'detach' && !refInput.trim()) {
      toast.error(mode === 'new' ? '请填写新分支名' : '请填写要检出的已有分支名');
      return;
    }
    setBusy('add'); setError(null); setLastOutput(null);
    try {
      const input = mode === 'new'
        ? { path: p, newBranch: refInput.trim() }
        : mode === 'existing'
          ? { path: p, branch: refInput.trim() }
          : { path: p, commitish: refInput.trim() || undefined };
      const res = await api.addWorktree(repo, input);
      toast.success('已添加工作树', p);
      setLastOutput(res.output || res.message || null);
      setPathInput('');
      setRefInput('');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('添加工作树失败', msg);
    } finally { setBusy(null); }
  };

  const remove = async (w: WorktreeInfo, force: boolean) => {
    const ok = await confirm({
      title: (force ? '强制移除' : '移除') + '工作树',
      message: '将从仓库的工作树清单中移除「' + w.path + '」' + (force ? '，--force 会连同其中未提交的修改一起丢弃（无法恢复）。' : '。如果该目录中还有未提交的修改或未跟踪文件，Git 会拒绝移除；此时可先清理，或使用「强制移除」。目录本身的内容会保留，但不再是一个可用工作树。') + (w.branch ? ' 分支 ' + w.branch + ' 本身不会被删除。' : ''),
      confirmLabel: force ? '强制移除' : '移除',
      danger: true,
    });
    if (!ok) return;
    setBusy('rm:' + w.path); setError(null);
    try {
      const res = await api.removeWorktree(repo, w.path, force);
      toast.success('已移除工作树', w.path);
      setLastOutput(res.output || res.message || null);
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('移除工作树失败', msg);
    } finally { setBusy(null); }
  };

  const prune = async () => {
    const ok = await confirm({
      title: '清理失效的工作树记录',
      message: '执行 git worktree prune：删除那些目录已经不存在的工作树的元数据记录。不会删除任何现存目录。',
      confirmLabel: '执行清理',
    });
    if (!ok) return;
    setBusy('prune'); setError(null);
    try {
      const res = await api.pruneWorktrees(repo);
      toast.success('已清理失效的工作树记录', res.message || undefined);
      setLastOutput(res.output || res.message || null);
      refresh();
      await load();
    } catch (e) {
      toast.error('清理工作树失败', errorDetail(e) || errorText(e));
    } finally { setBusy(null); }
  };

  const items = list ?? [];
  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div className="card__title"><FolderGit2 size={15} /> 工作树列表 <span className="badge badge--muted">{items.length}</span></div>
          <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void prune()} title="git worktree prune：清理已不存在目录的元数据"><Eraser size={13} /> 清理失效记录</button>
        </div>
        {loading && list === null ? (
          <div className="center-load"><Spinner /> 读取工作树…</div>
        ) : items.length === 0 ? (
          <EmptyState icon={<FolderGit2 size={22} />} title="没有工作树信息" />
        ) : (
          <div className="file-list panel-enter">
            {items.map((w) => (
              <div key={w.path} className="list-row wt-row">
                <div className="list-row__icon list-row__icon--blue"><FolderGit2 size={16} /></div>
                <div className="list-row__main">
                  <div className="list-row__title">
                    <span className="mono wt-path" title={w.path}>{w.path}</span>
                    {w.isMain && <span className="badge badge--green">主工作树</span>}
                    {w.bare && <span className="badge badge--muted">bare</span>}
                    {w.locked && <span className="badge badge--amber">已锁定</span>}
                    {w.prunable && <span className="badge badge--red">可清理</span>}
                    {w.branch ? <span className="badge badge--blue"><GitBranch size={10} /> {w.branch}</span> : <span className="badge badge--amber">分离 HEAD</span>}
                  </div>
                  <div className="list-row__sub">
                    <span className="sha">{w.shortHead || '—'}</span>
                    {w.detached && <span className="muted">detached</span>}
                  </div>
                </div>
                <div className="list-row__actions">
                  {busy === 'rm:' + w.path && <Spinner size={13} />}
                  {!w.isMain && (
                    <>
                      <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void remove(w, false)}><Trash2 size={13} /> 移除</button>
                      <button type="button" className="btn btn--sm btn--danger" disabled={busy !== null} onClick={() => void remove(w, true)} title="git worktree remove --force：丢弃未提交修改">强制移除</button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card__head">
          <div className="card__title"><Plus size={15} /> 添加工作树</div>
        </div>
        <div style={{ padding: '0 14px 14px' }}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="wt-path">目录路径</label>
              <input id="wt-path" className="input input--sm mono" value={pathInput} onChange={(e) => setPathInput(e.target.value)} placeholder="例如 D:\\my-repo-wt 或 ../my-repo-wt" disabled={busy !== null} />
            </div>
            <div className="field">
              <label htmlFor="wt-mode">检出方式</label>
              <select id="wt-mode" className="select select--sm" value={mode} onChange={(e) => { setMode(e.target.value as 'new' | 'existing' | 'detach'); setRefInput(''); }} disabled={busy !== null}>
                <option value="new">新建分支（worktree add -b）</option>
                <option value="existing">检出已有分支（worktree add &lt;path&gt; &lt;branch&gt;）</option>
                <option value="detach">分离 HEAD（--detach，可指定提交）</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="wt-ref">{mode === 'new' ? '新分支名' : mode === 'existing' ? '已有分支名' : '提交（留空 = HEAD）'}</label>
              <input id="wt-ref" className="input input--sm mono" value={refInput} onChange={(e) => setRefInput(e.target.value)} placeholder={mode === 'new' ? '例如 feature/login' : mode === 'existing' ? '例如 main' : '例如 HEAD~1 或提交 SHA'}
                onKeyDown={(e) => { if (e.key === 'Enter') void add(); }} disabled={busy !== null} />
            </div>
          </div>
          <div className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn btn--primary btn--sm" disabled={busy !== null} onClick={() => void add()}>
              {busy === 'add' ? <Spinner size={13} /> : <FolderPlus size={13} />} 添加工作树
            </button>
          </div>
        </div>
      </div>

      {error && <div className="warn-box warn-box--red notice-enter" role="alert"><AlertTriangle size={14} /><div><strong>操作失败</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>}
      {lastOutput && (
        <div key={lastOutput} className="card panel-enter">
          <div className="card__head"><div className="card__title"><Info size={15} /> 上次操作输出</div></div>
          <div style={{ padding: '0 14px 14px' }}><pre className="output-box">{lastOutput}</pre></div>
        </div>
      )}
    </div>
  );
}

/* ============================ 子模块 ============================ */

function subStatusInfo(status: string): { label: string; cls: string } {
  const c = status.trim().charAt(0);
  if (c === '+') return { label: '检出提交与索引不一致', cls: 'badge badge--amber' };
  if (c === '-') return { label: '未初始化', cls: 'badge badge--muted' };
  if (c === 'U') return { label: '合并冲突', cls: 'badge badge--red' };
  return { label: '已同步', cls: 'badge badge--green' };
}

function SubmodulesPanel({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [list, setList] = useState<SubmoduleInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [pathInput, setPathInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastOutput, setLastOutput] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.submodules(repo);
      setList(res.submodules);
    } catch (e) {
      toast.error('读取子模块列表失败', errorDetail(e) || errorText(e));
      setList([]);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const update = async (init: boolean, recursive: boolean, path?: string) => {
    const ok = await confirm({
      title: '更新子模块',
      message: '将执行 git submodule update' + (init ? ' --init' : '') + (recursive ? ' --recursive' : '') + (path ? ' -- ' + path : '') + '：检出子模块到父仓库记录的提交。如果子模块尚未初始化，Git 会按 .gitmodules 中的 URL 克隆（需要网络或可访问的本地路径）。',
      confirmLabel: '执行更新',
    });
    if (!ok) return;
    setBusy('update' + (path || '')); setError(null); setLastOutput(null);
    try {
      const res = await api.submoduleUpdate(repo, { init, recursive, path });
      toast.success('子模块更新完成', res.message || undefined);
      setLastOutput(res.output || res.message || '更新完成（无输出）');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('更新子模块失败', msg);
    } finally { setBusy(null); }
  };

  const sync = async () => {
    const ok = await confirm({
      title: '同步子模块 URL',
      message: '将执行 git submodule sync --recursive：把 .gitmodules 中的远程 URL 同步到子模块的本地配置（不会拉取或切换提交）。',
      confirmLabel: '执行同步',
    });
    if (!ok) return;
    setBusy('sync'); setError(null); setLastOutput(null);
    try {
      const res = await api.submoduleSync(repo, true);
      toast.success('子模块 URL 已同步', res.message || undefined);
      setLastOutput(res.output || res.message || '同步完成（无输出）');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('同步子模块失败', msg);
    } finally { setBusy(null); }
  };

  const add = async () => {
    const u = url.trim(); const p = pathInput.trim();
    if (!u || !p) { toast.error('请填写子模块仓库 URL 和路径', '例如 URL：https://… 或本地裸仓库路径；路径：libs/foo。'); return; }
    const ok = await confirm({
      title: '添加子模块',
      message: '将执行 git submodule add ' + u + ' ' + p + '：克隆子模块并把它的检出提交记录到父仓库，同时修改 .gitmodules 与索引。添加完成后需要提交这些变更。访问远程仓库可能需要凭据或网络。',
      confirmLabel: '添加子模块',
    });
    if (!ok) return;
    setBusy('add'); setError(null); setLastOutput(null);
    try {
      const res = await api.submoduleAdd(repo, u, p);
      toast.success('已添加子模块', p);
      setLastOutput(res.output || res.message || '添加完成');
      setUrl(''); setPathInput('');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('添加子模块失败', msg);
    } finally { setBusy(null); }
  };

  const items = list ?? [];
  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div className="card__title"><Package size={15} /> 子模块列表 <span className="badge badge--muted">{items.length}</span></div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn btn--sm btn--primary" disabled={busy !== null} onClick={() => void update(true, true)} title="git submodule update --init --recursive">
              {busy === 'update' ? <Spinner size={13} /> : <Download size={13} />} 初始化并更新全部
            </button>
            <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void sync()} title="git submodule sync --recursive">
              {busy === 'sync' ? <Spinner size={13} /> : <Link2 size={13} />} 同步 URL
            </button>
          </div>
        </div>
        {loading && list === null ? (
          <div className="center-load"><Spinner /> 读取子模块…</div>
        ) : items.length === 0 ? (
          <EmptyState icon={<Package size={22} />} title="这个仓库没有子模块（或没有 .gitmodules）" />
        ) : (
          <div className="file-list panel-enter">
            {items.map((m) => {
              const st = subStatusInfo(m.status);
              return (
                <div key={m.path} className="list-row sub-row">
                  <div className="list-row__icon list-row__icon--purple"><Package size={16} /></div>
                  <div className="list-row__main">
                    <div className="list-row__title">
                      <span className="list-row__name">{m.name}</span>
                      <span className={st.cls} title={m.status ? 'git submodule status 原始输出：' + m.status : undefined}>{st.label}</span>
                      {m.branch && <span className="badge badge--blue"><GitBranch size={10} /> {m.branch}</span>}
                      {!m.configured && <span className="badge badge--amber">未在 .git/config 中配置</span>}
                    </div>
                    <div className="list-row__sub">
                      <span className="mono">{m.path}</span>
                      <span className="muted mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 320 }} title={m.url}>{m.url || '（无 URL）'}</span>
                      {m.sha && <span className="sha" title={m.describe || undefined}>{m.sha.slice(0, 7)}</span>}
                    </div>
                  </div>
                  <div className="list-row__actions">
                    <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void update(true, true, m.path)} title="仅更新这个子模块（--init --recursive）">
                      <Download size={13} /> 更新
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card__head">
          <div className="card__title"><Plus size={15} /> 添加子模块</div>
        </div>
        <div style={{ padding: '0 14px 14px' }}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="sub-url">子模块仓库 URL</label>
              <input id="sub-url" className="input input--sm mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… 或本地仓库路径" disabled={busy !== null} />
            </div>
            <div className="field">
              <label htmlFor="sub-path">检出路径</label>
              <input id="sub-path" className="input input--sm mono" value={pathInput} onChange={(e) => setPathInput(e.target.value)} placeholder="例如 libs/shared" disabled={busy !== null}
                onKeyDown={(e) => { if (e.key === 'Enter') void add(); }} />
            </div>
          </div>
          <div className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn btn--primary btn--sm" disabled={busy !== null} onClick={() => void add()}>
              {busy === 'add' ? <Spinner size={13} /> : <Plus size={13} />} 添加子模块
            </button>
          </div>
        </div>
      </div>

      {error && <div className="warn-box warn-box--red notice-enter" role="alert"><AlertTriangle size={14} /><div><strong>操作失败</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>}
      {lastOutput && (
        <div key={lastOutput} className="card panel-enter">
          <div className="card__head"><div className="card__title"><Info size={15} /> 上次操作输出</div></div>
          <div style={{ padding: '0 14px 14px' }}><pre className="output-box">{lastOutput}</pre></div>
        </div>
      )}
    </div>
  );
}

/* ============================ 二分调试 ============================ */

const BISECT_KIND: Record<BisectLogEntry['kind'], { label: string; cls: string }> = {
  start: { label: '开始', cls: 'badge badge--blue' },
  good: { label: 'good', cls: 'badge badge--green' },
  bad: { label: 'bad', cls: 'badge badge--red' },
  skip: { label: 'skip', cls: 'badge badge--amber' },
  range: { label: '范围', cls: 'badge badge--purple' },
  other: { label: '记录', cls: 'badge badge--muted' },
};

function BisectPanel({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [state, setState] = useState<BisectState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [bad, setBad] = useState('HEAD');
  const [good, setGood] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.bisect(repo);
      setState(res);
    } catch (e) {
      toast.error('读取二分调试状态失败', errorDetail(e) || errorText(e));
      setState(null);
    } finally { setLoading(false); }
  };
  useEffect(() => { setOutput(null); setError(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const start = async () => {
    const b = bad.trim();
    const goods = good.trim().split(/[,\s]+/).filter(Boolean);
    if (!b && goods.length === 0) {
      toast.error('请至少指定一个"坏"提交或"好"提交', '通常填写坏提交（默认 HEAD）和一个已知的好提交，Git 才能在两者之间二分。');
      return;
    }
    const ok = await confirm({
      title: '开始二分调试',
      message: '将执行 git bisect start' + (b ? ' ' + b : '') + goods.map((g) => ' ' + g).join('') + '：Git 会检出中间位置的提交供你测试，期间工作区与 HEAD 会被切换。请确保当前工作区干净（有改动请先提交或储藏）；结束后点击「重置二分」回到原来的分支。',
      confirmLabel: '开始二分',
    });
    if (!ok) return;
    setBusy('start'); setError(null); setOutput(null);
    try {
      const res = await api.bisectStart(repo, b || undefined, goods);
      setOutput(res.output || res.message || '二分调试已开始。');
      toast.success('二分调试已开始', '当前已检出候选提交，请测试后标记 好 / 坏。');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('开始二分调试失败', msg);
    } finally { setBusy(null); }
  };

  const mark = async (term: 'good' | 'bad' | 'skip') => {
    setBusy(term); setError(null);
    try {
      const res = await api.bisectMark(repo, term);
      setOutput(res.output || res.message || '已标记：' + term);
      const label = term === 'good' ? '好提交 (good)' : term === 'bad' ? '坏提交 (bad)' : '跳过 (skip)';
      toast.success('已把当前提交标记为 ' + label);
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('标记失败', msg);
    } finally { setBusy(null); }
  };

  const reset = async () => {
    const ok = await confirm({
      title: '重置二分调试',
      message: '将执行 git bisect reset：结束二分调试并切回开始二分之前所在的分支/提交。如果当前工作区因测试产生了改动，重置可能会被拒绝或覆盖，请先处理。',
      confirmLabel: '重置二分',
    });
    if (!ok) return;
    setBusy('reset'); setError(null);
    try {
      const res = await api.bisectReset(repo);
      setOutput(res.output || res.message || '二分调试已重置。');
      toast.success('二分调试已重置', '已回到开始二分前的分支。');
      refresh();
      await load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setError(msg); toast.error('重置二分失败', msg);
    } finally { setBusy(null); }
  };

  if (loading && state === null) {
    return <div className="card"><div className="center-load"><Spinner /> 读取二分调试状态…</div></div>;
  }

  return (
    <div className="view-stack">
      {state?.active ? (
        <>
          <div key="bisect-active" className="card panel-enter">
            <div className="card__head">
              <div className="card__title"><Search size={15} /> 二分调试进行中 <span className="badge badge--amber">bisect</span></div>
              <button type="button" className="btn btn--sm btn--danger" disabled={busy !== null} onClick={() => void reset()}><X size={13} /> 重置二分（返回原分支）</button>
            </div>
            <div style={{ padding: '12px 14px' }}>
              <div key={state.currentSha || 'current'} className="bisect-current panel-enter">
                <div className="bisect-current__label">当前候选提交（已检出到工作区）</div>
                <div className="bisect-current__sha mono">{state.currentSha || '—'}</div>
                <div className="bisect-current__subject">{state.currentSubject || '（无法读取当前提交说明）'}</div>
                <div className="row" style={{ gap: 14, marginTop: 8, flexWrap: 'wrap' }}>
                  {typeof state.remaining === 'number' && <span className="badge badge--blue">剩余候选提交约 {state.remaining} 个</span>}
                  {state.steps && <span className="badge badge--muted">good {state.steps.good} · bad {state.steps.bad}</span>}
                  {state.startSha && <span className="badge badge--muted">起始：<span className="mono">{state.startSha.slice(0, 7)}</span></span>}
                </div>
              </div>
              <div className="conflict-strategies" style={{ marginTop: 14 }}>
                <button type="button" className="btn btn--primary" disabled={busy !== null} onClick={() => void mark('good')} title="当前提交没有该问题（git bisect good）">
                  {busy === 'good' ? <Spinner size={14} /> : <CheckCircle2 size={14} />} 这是个好提交（good）
                </button>
                <button type="button" className="btn btn--danger-solid" disabled={busy !== null} onClick={() => void mark('bad')} title="当前提交存在该问题（git bisect bad）">
                  {busy === 'bad' ? <Spinner size={14} /> : <AlertTriangle size={14} />} 这是个坏提交（bad）
                </button>
                <button type="button" className="btn" disabled={busy !== null} onClick={() => void mark('skip')} title="当前提交无法测试/结果不可判定（git bisect skip）">
                  {busy === 'skip' ? <Spinner size={14} /> : <SkipForward size={14} />} 跳过（skip）
                </button>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          <div key="bisect-idle" className="card panel-enter">
            <div className="card__head">
              <div className="card__title"><Search size={15} /> 开始二分调试</div>
            </div>
            <div style={{ padding: '0 14px 14px' }}>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="bisect-bad">坏提交（bad）—— 已知存在问题的提交（默认 HEAD）</label>
                  <input id="bisect-bad" className="input input--sm mono" value={bad} onChange={(e) => setBad(e.target.value)} placeholder="HEAD 或提交 SHA" disabled={busy !== null} />
                </div>
                <div className="field">
                  <label htmlFor="bisect-good">好提交（good）—— 已知正常的提交，多个用逗号或空格分隔</label>
                  <input id="bisect-good" className="input input--sm mono" value={good} onChange={(e) => setGood(e.target.value)} placeholder="例如 v1.0 或 3f2a9c1" disabled={busy !== null}
                    onKeyDown={(e) => { if (e.key === 'Enter') void start(); }} />
                </div>
              </div>
              <div className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn--primary btn--sm" disabled={busy !== null} onClick={() => void start()}>
                  {busy === 'start' ? <Spinner size={13} /> : <Play size={13} />} 开始二分调试
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {error && <div className="warn-box warn-box--red notice-enter" role="alert"><AlertTriangle size={14} /><div><strong>操作失败</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>}
      {output && (
        <div key={output} className="card panel-enter">
          <div className="card__head"><div className="card__title"><Info size={15} /> 命令输出</div></div>
          <div style={{ padding: '0 14px 14px' }}><pre className="output-box" style={{ maxHeight: 160 }}>{output}</pre></div>
        </div>
      )}

      <div className="card">
        <div className="card__head">
          <div className="card__title"><ListTree size={15} /> 二分日志 <span className="badge badge--muted">{state?.log?.length || 0}</span></div>
        </div>
        {!state || state.log.length === 0 ? (
          <EmptyState icon={<Search size={22} />} title="还没有二分日志" />
        ) : (
          <div className="file-list panel-enter">
            {state.log.map((entry, i) => {
              const k = BISECT_KIND[entry.kind] || BISECT_KIND.other;
              return (
                <div key={i} className="log-run__line bisect-log-row">
                  <span className="rebase-row__idx">{i + 1}</span>
                  <span className={k.cls}>{k.label}</span>
                  {entry.kind === 'good' || entry.kind === 'bad' || entry.kind === 'skip' ? (
                    <>
                      <span className="sha">{entry.shortSha}</span>
                      <span className="small" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={entry.subject}>{entry.subject}</span>
                    </>
                  ) : (
                    <span className="small mono" style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap' }}>{entry.raw}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================ 清理未跟踪 ============================ */

function CleanPanel({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [preview, setPreview] = useState<CleanPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.cleanPreview(repo);
      setPreview(res);
      setSelected(new Set(res.files));
    } catch (e) {
      toast.error('读取清理预览失败', errorDetail(e) || errorText(e));
      setPreview({ files: [], dirs: [] });
    } finally { setLoading(false); }
  };
  useEffect(() => { setOutput(null); setError(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const files = preview?.files || [];
  const dirs = preview?.dirs || [];
  const allSelected = files.length > 0 && files.every((f) => selected.has(f));
  const selectedFiles = files.filter((f) => selected.has(f));
  const partial = files.length > 0 && !allSelected && selectedFiles.length > 0;
  const nothingToDo = files.length === 0 && dirs.length === 0 && !includeIgnored;

  const toggle = (f: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(f)) next.delete(f); else next.add(f);
      return next;
    });
  };

  const clean = async () => {
    if (busy) return;
    if (files.length > 0 && selectedFiles.length === 0) {
      toast.error('没有选中要清理的文件', '请至少勾选一个未跟踪文件，或点击「全选」。');
      return;
    }
    if (nothingToDo) return;
    const parts: string[] = [];
    if (partial) parts.push('将永久删除选中的 ' + selectedFiles.length + ' 个未跟踪文件');
    else {
      if (files.length > 0) parts.push(files.length + ' 个未跟踪文件');
      if (dirs.length > 0) parts.push(dirs.length + ' 个未跟踪目录（' + dirs.slice(0, 5).join('、') + (dirs.length > 5 ? ' 等' : '') + '，含其下所有内容）');
      if (parts.length === 0) parts.push('所有未跟踪文件与目录');
    }
    let msg = '将执行 git clean -fd' + (includeIgnored ? ' -x' : '') + '（不可恢复）：' + parts.join('、') + '。';
    if (partial) msg += ' 未选中的文件与预览中的未跟踪目录不会被清理。';
    if (includeIgnored) msg += ' 由于勾选了「包含被忽略的文件」，.gitignore 所忽略的文件与目录（例如 node_modules、构建产物、本地配置等，预览中并不列出）也会一并被永久删除！';
    msg += ' 已跟踪文件的修改不会被清理。';
    const ok = await confirm({ title: '清理未跟踪文件', message: msg, confirmLabel: '永久删除', danger: true });
    if (!ok) return;
    setBusy(true); setError(null); setOutput(null);
    try {
      const paths = partial ? selectedFiles : undefined;
      const res = await api.clean(repo, includeIgnored, paths);
      setOutput(res.output || res.message || '清理完成（没有文件需要删除）。');
      toast.success('清理完成', partial ? '已删除选中的 ' + selectedFiles.length + ' 个未跟踪文件' : '未跟踪文件已清理');
      refresh();
      await load();
    } catch (e) {
      const em = errorDetail(e) || errorText(e);
      setError(em); toast.error('清理失败', em);
    } finally { setBusy(false); }
  };

  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div className="card__title"><Eraser size={15} /> 清理未跟踪文件（git clean）</div>
          <button type="button" className="btn btn--sm" disabled={loading || busy} onClick={() => void load()}><RefreshCw size={13} /> 重新预览</button>
        </div>
        <div style={{ padding: '0 14px 12px' }}>
          <div className="warn-box" style={{ marginBottom: 12 }}>
            <AlertTriangle size={14} />
            <div>
              <strong>清理是不可恢复的删除操作。</strong> 预览只列出未跟踪的普通文件与目录。<strong>请勿勾选「包含被忽略的文件」</strong>，除非你非常清楚 .gitignore 里忽略了什么——它可能会删除 node_modules、构建输出、本地 .env 配置等未被跟踪也无法通过 Git 恢复的内容。
            </div>
          </div>
          <div className="row" style={{ gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="check" title="git clean -x：同时删除被 .gitignore 忽略的文件与目录">
              <input type="checkbox" checked={includeIgnored} onChange={(e) => setIncludeIgnored(e.target.checked)} disabled={busy} /> 包含被忽略的文件（-x，危险）
            </label>
            {files.length > 0 && (
              <>
                <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setSelected(allSelected ? new Set() : new Set(files))}>
                  {allSelected ? '取消全选' : '全选'}
                </button>
                <span className="muted small">已选 {selectedFiles.length} / {files.length} 个文件</span>
              </>
            )}
          </div>
        </div>
        {loading && preview === null ? (
          <div className="center-load"><Spinner /> 生成清理预览…</div>
        ) : files.length === 0 && dirs.length === 0 ? (
          <EmptyState icon={<CheckCircle2 size={22} />} title="没有可清理的未跟踪文件" />
        ) : (
          <div className="clean-preview panel-enter">
            {dirs.length > 0 && (
              <div className="clean-group">
                <div className="clean-group__head"><strong>未跟踪目录</strong> <span className="badge badge--muted">{dirs.length}</span></div>
                <div className="clean-list">
                  {dirs.map((d) => (
                    <div key={d} className="clean-item clean-item--dir"><FolderGit2 size={13} /><span className="mono">{d}/</span><span className="badge badge--amber">目录</span></div>
                  ))}
                </div>
              </div>
            )}
            {files.length > 0 && (
              <div className="clean-group">
                <div className="clean-group__head"><strong>未跟踪文件</strong> <span className="badge badge--muted">{files.length}</span></div>
                <div className="clean-list">
                  {files.map((f) => (
                    <label key={f} className={'clean-item' + (selected.has(f) ? ' is-checked' : '')}>
                      <input type="checkbox" checked={selected.has(f)} onChange={() => toggle(f)} disabled={busy} />
                      <span className="mono">{f}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        <div className="row" style={{ padding: '0 14px 14px', gap: 10, alignItems: 'center' }}>
          <button type="button" className="btn btn--danger-solid btn--sm" disabled={busy || loading || nothingToDo || (files.length > 0 && selectedFiles.length === 0)} onClick={() => void clean()}>
            {busy ? <Spinner size={13} /> : <Eraser size={13} />} {partial ? '清理选中的 ' + selectedFiles.length + ' 个文件' : '清理未跟踪文件'}
          </button>
        </div>
      </div>

      {error && <div className="warn-box warn-box--red notice-enter" role="alert"><AlertTriangle size={14} /><div><strong>清理失败</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>}
      {output && (
        <div key={output} className="card panel-enter">
          <div className="card__head"><div className="card__title"><Info size={15} /> 清理输出</div></div>
          <div style={{ padding: '0 14px 14px' }}><pre className="output-box" style={{ maxHeight: 160 }}>{output}</pre></div>
        </div>
      )}
    </div>
  );
}

/* ============================ 引用日志 reflog ============================ */

function ReflogPanel({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [entries, setEntries] = useState<ReflogEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.reflog(repo, 200);
      setEntries(res.entries);
    } catch (e) {
      toast.error('读取引用日志失败', errorDetail(e) || errorText(e));
      setEntries([]);
    } finally { setLoading(false); }
  };
  useEffect(() => { setError(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const hardReset = async (e: ReflogEntry) => {
    const ok = await confirm({
      title: '硬重置到 ' + e.shortSha,
      message: '将执行 git reset --hard ' + e.shortSha + '（对应 ' + e.selector + '：' + e.action + ' ' + e.message + '）。当前分支的 HEAD 会移动到该提交，工作区与暂存区中未提交的更改会被丢弃；该提交之后的提交历史不再位于当前分支上（仍可通过 reflog 找回）。',
      confirmLabel: '硬重置到此提交',
      danger: true,
    });
    if (!ok) return;
    setBusy(e.sha); setError(null);
    try {
      const res = await api.reset(repo, e.sha, 'hard');
      toast.success('已硬重置到 ' + e.shortSha, res.message || undefined);
      refresh();
      await load();
    } catch (err) {
      const msg = errorDetail(err) || errorText(err);
      setError(msg); toast.error('重置失败', msg);
    } finally { setBusy(null); }
  };

  const list = entries ?? [];
  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div className="card__title"><History size={15} /> 引用日志 <span className="badge badge--muted">{list.length}</span></div>
          <button type="button" className="btn btn--sm" disabled={loading} onClick={() => void load()}><RefreshCw size={13} /> 刷新</button>
        </div>
        {error && <div className="warn-box warn-box--red notice-enter" style={{ margin: '0 14px 12px' }} role="alert"><AlertTriangle size={14} /><div><strong>操作失败</strong><div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{error}</div></div></div>}
        {loading && entries === null ? (
          <div className="center-load"><Spinner /> 读取引用日志…</div>
        ) : list.length === 0 ? (
          <EmptyState icon={<History size={22} />} title="引用日志为空" />
        ) : (
          <div className="reflog-list panel-enter">
            {list.map((e) => (
              <div key={e.index} className="reflog-row">
                <span className="reflog-row__selector mono">{e.selector}</span>
                <span className="badge badge--muted reflog-row__action">{e.action}</span>
                <span className="reflog-row__sha mono" title={e.sha}>{e.shortSha}</span>
                <span className="reflog-row__msg" title={e.message}>{e.message}</span>
                <span className="reflog-row__time" title={fmtDate(e.date) + ' ' + fmtClock(e.date)}>{relTime(e.date)}</span>
                <div className="reflog-row__actions">
                  <button type="button" className="icon-btn icon-btn--sm" title="复制完整 SHA" aria-label="复制完整 SHA" onClick={() => { void copyText(e.sha); toast.info('已复制提交 SHA', e.sha); }}><Copy size={13} /></button>
                  <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void hardReset(e)} title="git reset --hard 到该提交">
                    {busy === e.sha ? <Spinner size={13} /> : <RotateCcw size={13} />} 硬重置到此
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
