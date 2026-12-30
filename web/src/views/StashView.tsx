import { useEffect, useState } from 'react';
import {
  Archive, ArchiveRestore, RefreshCw, Trash2, Eye, GitBranch, Layers, ArrowUpFromLine, CheckCircle2,
} from 'lucide-react';
import type { StashEntry, WorktreeStatus } from '@shared/types';
import { api, ApiError, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { DiffView } from '../components/DiffView';
import { useToast, type ToastAction } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { EmptyState, Spinner, CopyButton } from '../components/ui';
import { relTime, fmtDate, fmtClock } from '../lib/format';
import '../sync.css';

export default function StashView({ repo, revision, refresh, navigate }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [stashes, setStashes] = useState<StashEntry[] | null>(null);
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const [diff, setDiff] = useState<{ unified: string; binary: boolean } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [stagedOnly, setStagedOnly] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const [actionError, setActionError] = useState<{ error: unknown; retry?: () => void } | null>(null);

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

  const load = async () => {
    setLoading(true);
    try {
      const [s, st] = await Promise.all([api.listStashes(repo), api.worktreeStatus(repo)]);
      setStashes(s.stashes);
      setStatus(st);
      setSelected((prev) => {
        if (prev !== null && s.stashes.some((x) => x.index === prev)) return prev;
        return s.stashes.length > 0 ? s.stashes[0].index : null;
      });
    } catch (e) {
      setActionError({ error: e, retry: () => void load() });
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  useEffect(() => {
    if (selected === null) { setDiff(null); return; }
    let cancelled = false;
    setDiffLoading(true);
    setDiff(null);
    api.stashShow(repo, selected)
      .then((d) => { if (!cancelled) setDiff(d); })
      .catch((e) => { if (!cancelled) toast.error('读取储藏差异失败', errorDetail(e) || errorText(e)); })
      .finally(() => { if (!cancelled) setDiffLoading(false); });
    return () => { cancelled = true; };
  }, [repo, selected, revision, toast]);

  const dirtyCount = status ? status.counts.total : 0;

  const pushStash = async () => {
    if (pushing) return;
    setPushing(true);
    setActionError(null);
    try {
      const res = await api.stashPush(repo, { message: message.trim() || undefined, includeUntracked, stagedOnly });
      const undo = await buildUndo('stash-push');
      toast.success('已储藏当前更改', res.message || undefined, undo);
      setMessage('');
      setStagedOnly(false);
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e, retry: () => void pushStash() });
    } finally {
      setPushing(false);
    }
  };

  const applyStash = async (s: StashEntry, pop: boolean) => {
    const ok = await confirm({
      title: pop ? '弹出储藏 #' + s.index : '应用储藏 #' + s.index,
      message: pop
        ? '将把该储藏的更改应用到当前工作区，成功后从储藏列表移除（stash pop）。如果发生冲突，储藏条目会保留。'
        : '将把该储藏的更改应用到当前工作区，但保留储藏条目（stash apply）。',
      confirmLabel: pop ? '弹出' : '应用',
    });
    if (!ok) return;
    setBusy((pop ? 'pop:' : 'apply:') + s.index);
    setActionError(null);
    try {
      const res = await api.stashApply(repo, s.index, pop);
      if (res.conflicted) {
        setActionError({ error: new ApiError(409, res.message || '应用储藏出现冲突', { detail: res.output }) });
      } else {
        toast.success('已' + (pop ? '弹出' : '应用') + '储藏 #' + s.index, res.message || undefined);
      }
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e });
    } finally {
      setBusy(null);
    }
  };

  const dropStash = async (s: StashEntry) => {
    const ok = await confirm({
      title: '删除储藏 #' + s.index,
      message: '删除储藏条目 stash@{' + s.index + '}。未应用的更改将无法找回。',
      confirmLabel: '删除储藏',
      danger: true,
    });
    if (!ok) return;
    setBusy('drop:' + s.index);
    setActionError(null);
    try {
      const res = await api.stashDrop(repo, s.index);
      const undo = await buildUndo('stash-drop');
      toast.success('已删除储藏 #' + s.index, res.message || undefined, undo);
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e });
    } finally {
      setBusy(null);
    }
  };

  const list = stashes ?? [];
  const current = selected === null ? null : list.find((s) => s.index === selected) || null;

  return (
    <>
      {actionError && (
        <div className="sync-error sync-error--page">
          <ErrorNextSteps error={actionError.error} repo={repo} onNavigate={navigate} onRetry={actionError.retry} onDone={() => { setActionError(null); refresh(); void load(); }} compact />
        </div>
      )}
      <div className="history">
      <div className="hist-list card">
        <div className="card__head" style={{ display: 'block' }}>
          <div className="card__title" style={{ marginBottom: 4 }}><Archive size={15} /> 储藏当前更改</div>
          <div className="form-col" style={{ marginTop: 10, gap: 8 }}>
            <input className="input input--sm" placeholder="储藏说明（可选）" value={message}
              onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && dirtyCount > 0) void pushStash(); }} disabled={pushing} aria-label="储藏说明" />
            <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
              <label className="check" title="连同未跟踪文件一起储藏（-u）"><input type="checkbox" checked={includeUntracked} onChange={(e) => setIncludeUntracked(e.target.checked)} disabled={pushing} /> 包含未跟踪文件 (-u)</label>
              <label className="check" title="仅储藏已暂存的更改（--staged）"><input type="checkbox" checked={stagedOnly} onChange={(e) => setStagedOnly(e.target.checked)} disabled={pushing} /> 仅已暂存 (--staged)</label>
            </div>
            <div className="row" style={{ alignItems: 'center', gap: 10 }}>
              <button type="button" className="btn btn--primary btn--sm" disabled={pushing || dirtyCount === 0} onClick={() => void pushStash()}>
                {pushing ? <Spinner size={13} /> : <ArrowUpFromLine size={13} />} 储藏当前更改
              </button>
              {status && dirtyCount === 0 && <span className="muted small"><CheckCircle2 size={12} /> 工作区干净，没有可储藏的更改</span>}
              {status && dirtyCount > 0 && <span className="muted small">当前有 {dirtyCount} 个未提交的更改（{status.counts.staged} 已暂存 / {status.counts.unstaged} 未暂存 / {status.counts.untracked} 未跟踪）</span>}
            </div>
          </div>
        </div>
        <div className="divider" />
        <div className="card__head" style={{ paddingBottom: 8 }}>
          <div className="card__title"><Layers size={15} /> 储藏列表 <span className="badge badge--muted">{list.length}</span></div>
          <button type="button" className="icon-btn icon-btn--sm" title="刷新" aria-label="刷新储藏" onClick={() => { refresh(); void load(); }}><RefreshCw size={13} /></button>
        </div>
        <div className="hist-list__scroll">
          {loading && !stashes ? (
            <div className="center-load"><Spinner /> 读取储藏…</div>
          ) : list.length === 0 ? (
            <EmptyState icon={<Archive size={22} />} title="还没有储藏条目" />
          ) : (
            <div className="panel-enter">
            {list.map((s) => {
              const busyRow = busy !== null && busy.endsWith(':' + s.index);
              return (
                <div key={s.ref} className={'list-row stash-row' + (selected === s.index ? ' is-selected' : '')} onClick={() => setSelected(s.index)} role="button" tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter') setSelected(s.index); }}>
                  <div className="list-row__icon list-row__icon--purple"><Archive size={16} /></div>
                  <div className="list-row__main">
                    <div className="list-row__title">
                      <span className="mono" style={{ color: 'var(--accent-text)' }}>stash@&#123;{s.index}&#125;</span>
                      <span className="list-row__name" title={s.message}>{s.message || '（无说明）'}</span>
                    </div>
                    <div className="list-row__sub">
                      {s.branch && <span className="badge badge--muted"><GitBranch size={10} /> {s.branch}</span>}
                      <span className="sha">{s.sha.slice(0, 7)}</span>
                      <span className="muted" title={fmtDate(s.date) + ' ' + fmtClock(s.date)}>{relTime(s.date)}</span>
                    </div>
                  </div>
                  <div className="list-row__actions" onClick={(e) => e.stopPropagation()}>
                    {busyRow && <Spinner size={13} />}
                    <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void applyStash(s, false)} title="git stash apply（保留储藏）"><ArchiveRestore size={13} /> 应用</button>
                    <button type="button" className="btn btn--sm btn--primary" disabled={busy !== null} onClick={() => void applyStash(s, true)} title="git stash pop（应用并移除）"><ArrowUpFromLine size={13} /> 弹出</button>
                    <button type="button" className="icon-btn icon-btn--sm icon-btn--danger" disabled={busy !== null} onClick={() => void dropStash(s)} title="git stash drop（永久删除）" aria-label={'删除储藏 ' + (s.message || s.sha.slice(0, 7))}><Trash2 size={13} /></button>
                  </div>
                </div>
              );
            })}
            </div>
          )}
        </div>
      </div>

      <section className="hist-detail card">
        <div className="detail">
          <div className="detail__subject" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Eye size={16} /> 储藏内容预览</div>
          {current ? (
            <>
              <div key={current.ref} className="detail__body panel-enter" style={{ marginTop: 4 }}>{current.message || '（无说明）'}</div>
              <div key={current.ref + '-meta'} className="detail__meta-grid panel-enter">
                <div className="detail__meta-item"><span className="k">引用</span><span className="v mono">stash@&#123;{current.index}&#125; <CopyButton text={current.ref} label="stash 引用" /></span></div>
                <div className="detail__meta-item"><span className="k">提交</span><span className="v mono">{current.sha.slice(0, 12)}</span></div>
                <div className="detail__meta-item"><span className="k">来源分支</span><span className="v mono">{current.branch || '—'}</span></div>
                <div className="detail__meta-item"><span className="k">储藏时间</span><span className="v">{fmtDate(current.date)} {fmtClock(current.date)}</span></div>
              </div>
              <div key={current.ref + '-actions'} className="detail__actions panel-enter">
                <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void applyStash(current, false)}><ArchiveRestore size={13} /> 应用到工作区</button>
                <button type="button" className="btn btn--sm btn--primary" disabled={busy !== null} onClick={() => void applyStash(current, true)}><ArrowUpFromLine size={13} /> 弹出并移除</button>
                <button type="button" className="btn btn--sm btn--danger" disabled={busy !== null} onClick={() => void dropStash(current)}><Trash2 size={13} /> 删除</button>
              </div>
            </>
          ) : (
            null
          )}
        </div>
        <div className="detail__body" style={{ paddingTop: 12 }}>
          {current ? (
            diffLoading ? <div className="center-load"><Spinner /> 读取储藏差异…</div>
              : diff ? <div className="code-panel panel-enter"><DiffView unified={diff.unified} binary={diff.binary} /></div>
                : <div className="diff-empty">无法读取该储藏的差异。</div>
          ) : (
            <EmptyState icon={<Archive size={22} />} title="储藏预览" />
          )}
        </div>
      </section>
      </div>
    </>
  );
}
