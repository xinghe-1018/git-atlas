import { useEffect, useMemo, useState } from 'react';
import {
  GitBranch, Plus, RefreshCw, Search, GitMerge, GitPullRequest, Trash2, Pencil, Check, MoreHorizontal,
  ArrowUp, ArrowDown, AlertTriangle, Globe, Copy as CopyIcon, Eye, Save, Archive,
} from 'lucide-react';
import type { BranchInfo, BranchesResult, WorktreeStatus } from '@shared/types';
import { api, ApiError, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast, type ToastAction } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { EmptyState, Spinner } from '../components/ui';
import { relTime, copyText } from '../lib/format';
import '../sync.css';

type CmpState = { ahead: number; behind: number } | 'loading' | 'error';
type MergeChoice = 'merge' | 'squash' | 'rebase';
interface DirtyGuardState { label: string; defaultMessage: string; total: number; resolve: (ok: boolean) => void }

export default function BranchesView({ repo, info, status, revision, refresh, navigate }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [data, setData] = useState<BranchesResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'local' | 'remote'>('local');
  const [q, setQ] = useState('');
  const [busyName, setBusyName] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<BranchInfo | null>(null);
  const [renameTarget, setRenameTarget] = useState<BranchInfo | null>(null);
  const [cmps, setCmps] = useState<Record<string, CmpState>>({});
  const [actionError, setActionError] = useState<{ error: unknown; retry?: () => void } | null>(null);
  const [dirtyGuard, setDirtyGuard] = useState<DirtyGuardState | null>(null);
  const [wtState, setWtState] = useState<{ operation: WorktreeStatus['repo']['operation']; conflicted: number } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listBranches(repo);
      setData(res);
    } catch (e) {
      toast.error('读取分支失败', errorDetail(e) || errorText(e));
    } finally {
      setLoading(false);
    }
    void api.worktreeStatus(repo)
      .then((st) => setWtState({ operation: st.repo.operation, conflicted: st.counts.conflicted }))
      .catch(() => { /* 状态探测失败不阻塞列表 */ });
  };

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const local = data?.local ?? [];
  const remote = data?.remote ?? [];
  const current = data?.current ?? info.branch;
  const localNames = useMemo(() => new Set(local.map((b) => b.name)), [local]);
  const list = tab === 'local' ? local : remote;
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return list;
    return list.filter((b) => b.name.toLowerCase().includes(s) || b.subject.toLowerCase().includes(s) || b.author.toLowerCase().includes(s));
  }, [list, q]);

  // 每个本地非当前分支相对当前分支的领先/落后（并发 ≤4；失败静默）。
  useEffect(() => {
    let cancelled = false;
    const targets = local.filter((b) => !b.current && b.name !== current);
    const init: Record<string, CmpState> = {};
    for (const b of targets) init[b.name] = 'loading';
    setCmps(init);
    if (!current || targets.length === 0) return;
    let idx = 0;
    const worker = async () => {
      while (!cancelled) {
        const i = idx++;
        if (i >= targets.length) return;
        const b = targets[i];
        try {
          const aheadRes = await api.compare(repo, current, b.name, 'branch');
          if (cancelled) return;
          const behindRes = await api.compare(repo, b.name, current, 'branch');
          if (cancelled) return;
          const val: CmpState = { ahead: aheadRes.commits.length, behind: behindRes.commits.length };
          setCmps((prev) => ({ ...prev, [b.name]: val }));
        } catch {
          if (!cancelled) setCmps((prev) => ({ ...prev, [b.name]: 'error' }));
        }
      }
    };
    const width = Math.min(4, targets.length);
    for (let k = 0; k < width; k += 1) void worker();
    return () => { cancelled = true; };
  }, [repo, local, current]);

  const activeOp = wtState?.operation ?? info.operation ?? status?.repo.operation ?? null;
  const conflicted = wtState?.conflicted ?? status?.counts.conflicted ?? 0;
  const opBlocked = Boolean(activeOp) || conflicted > 0;

  const buildUndo = async (action: string): Promise<ToastAction | undefined> => {
    try {
      const res = await api.oplog(repo, 1);
      const top = res.entries[0] as { id?: unknown; action?: unknown; undoable?: unknown; undone?: unknown } | undefined;
      if (!top || typeof top.id !== 'string' || top.action !== action || top.undoable !== true || top.undone === true) return undefined;
      const opId = top.id;
      return {
        label: '撤销',
        onClick: async () => {
          try {
            await api.undoLast(repo, opId);
            toast.success('已撤销');
            setActionError(null);
            refresh();
            void load();
          } catch (e) {
            setActionError({ error: e });
          }
        },
      };
    } catch {
      return undefined;
    }
  };

  const run = async (
    key: string,
    fn: () => Promise<{ ok: boolean; conflicted?: boolean; output: string; message?: string }>,
    okTitle: string,
    opts?: { action?: string; retry?: () => void },
  ) => {
    setBusyName(key);
    setActionError(null);
    try {
      const res = await fn();
      if (res.conflicted) {
        setActionError({ error: new ApiError(409, okTitle + ' 出现冲突', { detail: res.output }) });
        toast.info(okTitle + ' — 出现冲突', '请前往「冲突解决」处理冲突，然后继续或中止操作。');
      } else {
        const undo = opts?.action ? await buildUndo(opts.action) : undefined;
        toast.success(okTitle, res.message || undefined, undo);
      }
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e, retry: opts?.retry });
    } finally {
      setBusyName(null);
    }
  };

  const ensureReady = async (label: string, defaultMessage: string): Promise<boolean> => {
    let st: WorktreeStatus;
    try {
      st = await api.worktreeStatus(repo);
    } catch (e) {
      setActionError({ error: e });
      return false;
    }
    if (st.repo.operation) {
      toast.error('有进行中的操作', '请先完成或中止「' + st.repo.operation.label + '」');
      navigate('conflicts');
      return false;
    }
    if (st.counts.conflicted > 0) {
      toast.error('存在未解决的冲突', '请先前往「冲突解决」处理冲突。');
      navigate('conflicts');
      return false;
    }
    if (st.clean) return true;
    return await new Promise<boolean>((resolve) => {
      setDirtyGuard({ label, defaultMessage, total: st.counts.total, resolve });
    });
  };

  const checkout = async (b: BranchInfo) => {
    if (!(await ensureReady('切换分支', '切换前保存'))) return;
    const localName = b.isRemote ? b.name.replace(/^[^/]+\//, '') : b.name;
    const target = b.isRemote && localNames.has(localName) ? localName : b.name;
    await run('co:' + b.name, () => api.checkoutBranch(repo, target), '已切换到 ' + target, {
      action: 'branch-checkout',
      retry: () => void checkout(b),
    });
  };

  const rebaseOnto = async (b: BranchInfo) => {
    if (opBlocked) return;
    const cur = current || 'HEAD';
    const ok = await confirm({
      title: '变基当前分支',
      message: '将把当前分支 ' + cur + ' 重放到 ' + b.name + ' 之上。会重写 ' + cur + ' 的历史。',
      confirmLabel: '开始变基',
    });
    if (!ok) return;
    if (!(await ensureReady('变基', '变基前保存'))) return;
    await run('rebase:' + b.name, () => api.rebaseBranch(repo, b.name), '已将 ' + cur + ' 变基到 ' + b.name, { action: 'branch-rebase' });
  };

  const submitMerge = async (target: BranchInfo, choice: MergeChoice, message: string) => {
    const name = target.name;
    if (choice === 'rebase') {
      const cur = current || 'HEAD';
      if (!(await ensureReady('变基', '变基前保存'))) return;
      await run('rebase:' + name, () => api.rebaseBranch(repo, name), '已将 ' + cur + ' 变基到 ' + name, { action: 'branch-rebase' });
      return;
    }
    if (!(await ensureReady('合并', '合并前保存'))) return;
    if (choice === 'squash') {
      await run('merge:' + name, () => api.mergeBranch(repo, { branch: name, squash: true }), '已压缩 ' + name + ' 的更改，保存后生效', { action: 'branch-merge' });
    } else {
      await run('merge:' + name, () => api.mergeBranch(repo, { branch: name, noFf: true, message: message.trim() || undefined }), '已合并 ' + name + ' 到当前分支', { action: 'branch-merge' });
    }
  };

  const del = async (b: BranchInfo, force: boolean) => {
    if (opBlocked) return;
    const ok = await confirm({
      title: b.isRemote ? '删除远程分支' : '删除分支',
      message: b.isRemote
        ? '将从远端删除分支 ' + b.name + '（git push <remote> --delete <branch>）。此操作会影响协作者，且不可撤销。'
        : '将删除本地分支 ' + b.name + (force ? '（强制 -D）' : '（安全 -d，未合并时会失败）') + '。',
      confirmLabel: force ? '强制删除' : '删除分支',
      danger: true,
    });
    if (!ok) return;
    await run('del:' + b.name, () => api.deleteBranch(repo, b.name, { force, remote: b.isRemote }), '已删除分支 ' + b.name, { action: 'branch-delete' });
  };

  const delLocalFlow = async (b: BranchInfo) => {
    if (opBlocked) return;
    const ok = await confirm({ title: '删除本地分支', message: '删除本地分支 ' + b.name + '。未合并时 Git 会拒绝。', confirmLabel: '删除分支', danger: true });
    if (!ok) return;
    setBusyName('del:' + b.name);
    setActionError(null);
    try {
      await api.deleteBranch(repo, b.name, { force: false });
      const undo = await buildUndo('branch-delete');
      toast.success('已删除分支 ' + b.name, undefined, undo);
      refresh();
      void load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setBusyName(null);
      if (/not fully merged|未合并|not merged/i.test(msg)) {
        const force = await confirm({ title: '分支尚未完全合并', message: '分支 ' + b.name + ' 含有未合并的提交。强制删除会丢失这些提交。', confirmLabel: '强制删除 (-D)', danger: true });
        if (force) await run('del:' + b.name, () => api.deleteBranch(repo, b.name, { force: true }), '已强制删除分支 ' + b.name, { action: 'branch-delete' });
      } else {
        setActionError({ error: e });
      }
    } finally {
      setBusyName(null);
    }
  };

  const rename = async (v: string) => {
    if (!renameTarget) return;
    try {
      const res = await api.renameBranch(repo, renameTarget.name, v.trim(), false);
      const undo = await buildUndo('branch-rename');
      toast.success('已重命名为 ' + v.trim(), res.message || undefined, undo);
      setRenameTarget(null);
      setActionError(null);
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e });
      throw e;
    }
  };

  const compareWithCurrent = (b: BranchInfo) => {
    window.dispatchEvent(new CustomEvent('gitatlas:compare', {
      detail: { repo, base: current || 'HEAD', head: b.name, mode: 'branch' },
    }));
  };

  return (
    <div className="view-stack">
      <div className="toolbar">
        <div className="pill-tabs">
          <button type="button" className={'pill-tab' + (tab === 'local' ? ' is-active' : '')} onClick={() => setTab('local')}><GitBranch size={13} /> 本地分支 <span className="pill-count">{local.length}</span></button>
          <button type="button" className={'pill-tab' + (tab === 'remote' ? ' is-active' : '')} onClick={() => setTab('remote')}><Globe size={13} /> 远程分支 <span className="pill-count">{remote.length}</span></button>
        </div>
        <div className="search-box" style={{ width: 220 }}>
          <Search size={14} />
          <input className="input input--sm" placeholder="筛选分支…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="筛选分支" />
        </div>
        <span className="spacer" />
        <button type="button" className="icon-btn" title="刷新" aria-label="刷新分支" onClick={() => { refresh(); void load(); }}><RefreshCw size={14} /></button>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setCreateOpen(true)}><Plus size={14} /> 新建分支</button>
      </div>

      {actionError && (
        <ErrorNextSteps error={actionError.error} repo={repo} onNavigate={navigate} onRetry={actionError.retry} onDone={() => { setActionError(null); refresh(); void load(); }} compact />
      )}

      {current && (
        <div className="info-box" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <GitBranch size={14} color="var(--accent-text)" />
          <span>当前分支：<strong className="mono">{current}</strong></span>
          {data?.detached && <span className="badge badge--amber">游离 HEAD</span>}
          {info.upstream && <span className="badge badge--muted">上游 {info.upstream}</span>}
          {info.ahead > 0 && <span key={'ahead-' + info.ahead} className="badge badge--blue num-pop"><ArrowUp size={10} /> {info.ahead} 领先</span>}
          {info.behind > 0 && <span key={'behind-' + info.behind} className="badge badge--amber num-pop"><ArrowDown size={10} /> {info.behind} 落后</span>}
        </div>
      )}

      {opBlocked && (
        <div className="warn-box sync-op-warn" role="status">
          <AlertTriangle size={14} />
          <span>{activeOp ? '有进行中的「' + activeOp.label + '」操作，先处理完才能切换、合并或变基。' : '存在未解决的冲突，先处理完才能继续。'}</span>
          <button type="button" className="btn btn--sm" onClick={() => navigate('conflicts')}>去处理</button>
        </div>
      )}

      <div className="card">
        {loading && !data ? (
          <div className="center-load"><Spinner /> 读取分支…</div>
        ) : filtered.length === 0 ? (
          <EmptyState icon={tab === 'local' ? <GitBranch size={22} /> : <Globe size={22} />}
            title={q ? '没有匹配的分支' : tab === 'local' ? '还没有本地分支' : '没有远程分支'} />
        ) : (
          <div key={tab} className="panel-enter">
            {filtered.map((b) => {
              const isCurrent = tab === 'local' && (b.current || b.name === current);
              const busy = busyName !== null && (busyName === 'co:' + b.name || busyName === 'del:' + b.name || busyName === 'rebase:' + b.name || busyName === 'merge:' + b.name);
              const cmp: CmpState | undefined = !isCurrent && !b.isRemote ? cmps[b.name] : undefined;
              const blocked = opBlocked || busyName !== null;
              return (
                <div key={(b.isRemote ? 'r:' : 'l:') + b.name} className={'list-row branch-row' + (isCurrent ? ' is-current' : '')}>
                  <div className={'list-row__icon' + (isCurrent ? ' list-row__icon--green' : b.isRemote ? ' list-row__icon--blue' : '')}>
                    {b.isRemote ? <Globe size={16} /> : <GitBranch size={16} />}
                  </div>
                  <div className="list-row__main">
                    <div className="list-row__title">
                      <span className="list-row__name mono">{b.name}</span>
                      {isCurrent && <span className="badge badge--green"><Check size={10} /> 当前分支</span>}
                      {b.gone && <span className="badge badge--red"><AlertTriangle size={10} /> 上游已删除</span>}
                      {!b.isRemote && b.upstream && <span className="badge badge--muted" title="上游分支">{b.upstream}</span>}
                      {!b.isRemote && (b.ahead > 0 || b.behind > 0) && (
                        <span className="badge badge--blue" title="相对上游"><ArrowUp size={10} />{b.ahead} <ArrowDown size={10} />{b.behind}</span>
                      )}
                      {cmp === 'loading' && <span className="cmp-pill cmp-pill--loading" aria-label="正在比较与当前分支"><span className="cmp-dot" /></span>}
                      {cmp && cmp !== 'loading' && cmp !== 'error' && (
                        cmp.ahead === 0 && cmp.behind === 0
                          ? <span className="cmp-pill cmp-pill--same">与当前相同</span>
                          : <>
                              {cmp.ahead > 0 && <span className="cmp-pill cmp-pill--ahead">领先当前 {cmp.ahead}</span>}
                              {cmp.behind > 0 && <span className="cmp-pill cmp-pill--behind">落后当前 {cmp.behind}</span>}
                            </>
                      )}
                    </div>
                    <div className="list-row__sub">
                      <span className="sha">{b.shortSha}</span>
                      <span className="ellipsis" title={b.subject}>{b.subject || '（无提交说明）'}</span>
                      <span className="muted">· {b.author} · {relTime(b.date)}</span>
                    </div>
                  </div>
                  <div className="list-row__actions">
                    {busy && <Spinner size={13} />}
                    {!isCurrent && (
                      <button type="button" className="btn btn--sm" onClick={() => compareWithCurrent(b)} title={'查看 ' + b.name + ' 相对当前分支的差异'}><Eye size={13} /> 先看差异</button>
                    )}
                    {!isCurrent && (
                      <button type="button" className="btn btn--sm btn--primary" disabled={busy || blocked} onClick={() => void checkout(b)} title={opBlocked ? '有进行中的操作，暂不能切换分支' : b.isRemote ? (localNames.has(b.name.replace(/^[^/]+\//, '')) ? '本地已有同名分支，点击切换到它' : '检出并跟踪该远程分支') : '切换到该分支'}>
                        {b.isRemote ? (localNames.has(b.name.replace(/^[^/]+\//, '')) ? '检出' : '检出跟踪') : '检出'}
                      </button>
                    )}
                    {!b.isRemote && !isCurrent && (
                      <>
                        <button type="button" className="btn btn--sm" disabled={busy || blocked} onClick={() => setMergeTarget(b)} title={'合并 ' + b.name + ' 到当前分支'}><GitMerge size={13} /> 合并</button>
                        <button type="button" className="btn btn--sm" disabled={busy || blocked} onClick={() => void rebaseOnto(b)} title={'把当前分支变基到 ' + b.name}><GitPullRequest size={13} /> 变基</button>
                      </>
                    )}
                    {b.isRemote && (
                      <>
                        <button type="button" className="btn btn--sm" disabled={busy || blocked} onClick={() => setMergeTarget(b)} title={'合并 ' + b.name + ' 到当前分支'}><GitMerge size={13} /> 合并</button>
                        <button type="button" className="btn btn--sm" disabled={busy || blocked} onClick={() => void rebaseOnto(b)} title={'把当前分支变基到 ' + b.name}><GitPullRequest size={13} /> 变基</button>
                      </>
                    )}
                    <Menu
                      label={'分支 ' + b.name + ' 的更多操作'}
                      trigger={<MoreHorizontal size={14} />}
                      items={[
                        { label: '复制分支名', icon: <CopyIcon size={13} />, onClick: () => { void copyText(b.name); toast.success('已复制分支名'); } },
                        ...(!b.isRemote ? [
                          { label: '重命名…', icon: <Pencil size={13} />, disabled: opBlocked || busyName !== null, onClick: () => setRenameTarget(b) } as const,
                          'sep' as const,
                          { label: '删除分支' + (isCurrent ? '（当前分支不可删）' : ''), icon: <Trash2 size={13} />, danger: true, disabled: isCurrent || opBlocked || busyName !== null, onClick: () => void delLocalFlow(b) },
                        ] : [
                          'sep' as const,
                          { label: '删除远程分支', icon: <Trash2 size={13} />, danger: true, disabled: opBlocked || busyName !== null, onClick: () => void del(b, false) },
                        ]),
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {createOpen && (
        <CreateBranchModal
          local={local}
          remote={remote}
          tags={[]}
          headSha={data?.headSha ?? info.headSha}
          current={current}
          onClose={() => setCreateOpen(false)}
          onCreate={async (input) => {
            try {
              const res = await api.createBranch(repo, input);
              if (input.checkout) {
                const undo = await buildUndo('branch-create');
                toast.success('已创建并切换到 ' + input.name, res.message || undefined, undo);
              } else {
                const undo = await buildUndo('branch-create');
                toast.success('已创建分支 ' + input.name, res.message || undefined, undo);
              }
              setCreateOpen(false);
              refresh();
              void load();
            } catch (e) {
              toast.error('创建分支失败', errorDetail(e) || errorText(e));
              throw e;
            }
          }}
        />
      )}

      {mergeTarget && (
        <MergeModal
          target={mergeTarget}
          current={current || 'HEAD'}
          onClose={() => setMergeTarget(null)}
          onSubmit={async (choice, message) => {
            const target = mergeTarget;
            setMergeTarget(null);
            await submitMerge(target, choice, message);
          }}
        />
      )}

      {renameTarget && (
        <PromptModal
          title="重命名分支"
          label="新的分支名称"
          initial={renameTarget.name}
          confirmLabel="重命名"
          validate={(v) => (!v ? '名称不能为空' : /\s/.test(v) ? '名称不能包含空白字符' : v === renameTarget.name ? '新名称与旧名称相同' : null)}
          onSubmit={rename}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {dirtyGuard && (
        <DirtyGuardModal
          repo={repo}
          label={dirtyGuard.label}
          total={dirtyGuard.total}
          defaultMessage={dirtyGuard.defaultMessage}
          onNavigate={navigate}
          onCancel={() => { const g = dirtyGuard; setDirtyGuard(null); g.resolve(false); }}
          onDone={async (mode, message) => {
            if (mode === 'save') {
              const res = await api.save({ repo, message, includeUntracked: true });
              toast.success('已保存', res.commit ? res.commit.subject : undefined);
            } else {
              await api.stashPush(repo, { message: '操作前自动暂存', includeUntracked: true });
              toast.info('改动已放进暂存箱');
            }
            const g = dirtyGuard;
            setDirtyGuard(null);
            g.resolve(true);
            setActionError(null);
            refresh();
            void load();
          }}
        />
      )}
    </div>
  );
}

function DirtyGuardModal(props: {
  repo: string;
  label: string;
  total: number;
  defaultMessage: string;
  onCancel: () => void;
  onDone: (mode: 'save' | 'stash', message: string) => Promise<void>;
  onNavigate: ViewProps['navigate'];
}) {
  const { repo, label, total, defaultMessage, onCancel, onDone, onNavigate } = props;
  const [message, setMessage] = useState(defaultMessage);
  const [busy, setBusy] = useState<'save' | 'stash' | null>(null);
  const [error, setError] = useState<unknown>(null);

  const run = async (mode: 'save' | 'stash') => {
    if (busy) return;
    setBusy(mode);
    setError(null);
    try {
      await onDone(mode, message.trim() || defaultMessage);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      title="先处理未保存的改动"
      icon={<AlertTriangle size={15} color="var(--amber)" />}
      onClose={() => { if (!busy) onCancel(); }}
      footer={(
        <div className="sync-actions">
          <button type="button" className="btn btn--ghost" onClick={onCancel} disabled={busy !== null}>取消</button>
          <button type="button" className="btn" onClick={() => void run('stash')} disabled={busy !== null}>
            {busy === 'stash' ? <Spinner size={13} /> : <Archive size={13} />} 暂存改动，再继续
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void run('save')} disabled={busy !== null}>
            {busy === 'save' ? <Spinner size={13} /> : <Save size={13} />} 先保存，再继续
          </button>
        </div>
      )}
    >
      <div className="form-col">
                <div className="info-box">有 {total} 个未保存的改动。</div>
        <div className="field">
          <label className="field__label" htmlFor="dirty-save-msg">保存说明</label>
          <input id="dirty-save-msg" className="input" value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy !== null} autoFocus />
        </div>
        {error != null && <ErrorNextSteps error={error} repo={repo} onNavigate={onNavigate} compact />}
      </div>
    </Modal>
  );
}

function CreateBranchModal(props: {
  local: BranchInfo[];
  remote: BranchInfo[];
  tags: string[];
  headSha: string | null;
  current: string | null;
  onClose: () => void;
  onCreate: (input: { name: string; startPoint?: string; checkout?: boolean }) => Promise<void>;
}) {
  const { local, remote, headSha, current, onClose, onCreate } = props;
  const [name, setName] = useState('');
  const [startPoint, setStartPoint] = useState<string>(current || '');
  const [checkoutNow, setCheckoutNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const n = name.trim();
    if (!n) { setError('请输入分支名称'); return; }
    if (/\s/.test(n)) { setError('分支名称不能包含空白字符'); return; }
    if (local.some((b) => b.name === n)) { setError('已存在同名本地分支'); return; }
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name: n, startPoint: startPoint || undefined, checkout: checkoutNow });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="新建分支" icon={<GitBranch size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner size={13} />} 创建分支</button></>}>
      <div className="form-col">
        <div className="field">
          <label className="field__label" htmlFor="new-branch-name">分支名称</label>
          <input id="new-branch-name" className="input input--mono" autoFocus placeholder="例如 feature/login、fix/typo" value={name}
            onChange={(e) => { setName(e.target.value); setError(null); }} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} disabled={busy} />
        </div>
        <div className="field">
          <label className="field__label" htmlFor="new-branch-start">起点（start point）</label>
          <select id="new-branch-start" className="select" value={startPoint} onChange={(e) => setStartPoint(e.target.value)} disabled={busy}>
            {current && <option value={current}>当前分支 · {current} ({headSha ? headSha.slice(0, 7) : ''})</option>}
            {local.filter((b) => b.name !== current).map((b) => <option key={'l:' + b.name} value={b.name}>本地分支 · {b.name} ({b.shortSha})</option>)}
            {remote.map((b) => <option key={'r:' + b.name} value={b.name}>远程分支 · {b.name} ({b.shortSha})</option>)}
          </select>
        </div>
        <label className="check">
          <input type="checkbox" checked={checkoutNow} onChange={(e) => setCheckoutNow(e.target.checked)} disabled={busy} />
          创建后立即切换到新分支（git switch -c）
        </label>
        {error && <div className="warn-box warn-box--red" style={{ fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}

function MergeModal(props: {
  target: BranchInfo;
  current: string;
  onClose: () => void;
  onSubmit: (choice: MergeChoice, message: string) => Promise<void>;
}) {
  const { target, current, onClose, onSubmit } = props;
  const [choice, setChoice] = useState<MergeChoice>('merge');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      await onSubmit(choice, message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={'合并分支到 ' + current} icon={<GitMerge size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={(
        <div className="sync-actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
            {busy && <Spinner size={13} />} {choice === 'rebase' ? '变基' : '合并'}
          </button>
        </div>
      )}>
      <div className="form-col">
        <div className="info-box">
          {choice === 'rebase'
            ? <>将把当前分支 <strong className="mono">{current}</strong> 变基到 <strong className="mono">{target.name}</strong>（{target.shortSha}）之上。</>
            : <>将把 <strong className="mono">{target.name}</strong>（{target.shortSha}）合并进当前分支 <strong className="mono">{current}</strong>。</>}
        </div>
        <div className="field">
          <div className="field__label" id="merge-choice-label">合并方式</div>
          <div className="stack stack--sm" role="radiogroup" aria-labelledby="merge-choice-label">
            <label className="check"><input type="radio" name="merge-choice" checked={choice === 'merge'} onChange={() => setChoice('merge')} disabled={busy} /> 保留合并记录（保留分支历史）</label>
            <label className="check"><input type="radio" name="merge-choice" checked={choice === 'squash'} onChange={() => setChoice('squash')} disabled={busy} /> 压缩成一次保存</label>
            <label className="check"><input type="radio" name="merge-choice" checked={choice === 'rebase'} onChange={() => setChoice('rebase')} disabled={busy} /> 变基到对方</label>
          </div>
        </div>
        {choice !== 'rebase' && (
          <div className="field">
            <label className="field__label" htmlFor="merge-msg">提交说明（可选）</label>
            <input id="merge-msg" className="input" placeholder="留空则使用默认说明" value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy || choice === 'squash'} />
          </div>
        )}
      </div>
    </Modal>
  );
}
