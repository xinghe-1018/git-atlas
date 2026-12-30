import { useEffect, useMemo, useState } from 'react';
import { Terminal, RefreshCw, Trash2, Search, CheckCircle2, XCircle, ChevronRight, Copy, AlertTriangle, RotateCw } from 'lucide-react';
import type { JournalEntry, JournalSummaryEntry } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { Collapse, EmptyState, Spinner } from '../components/ui';
import { fmtClock, fmtDate, fmtDuration, basename, copyText } from '../lib/format';

export default function JournalView({ repo, revision }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [entries, setEntries] = useState<JournalSummaryEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<'all' | 'current'>('current');
  const [query, setQuery] = useState('');
  const [mutatingOnly, setMutatingOnly] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [details, setDetails] = useState<Record<number, JournalEntry>>({});
  const [detailLoading, setDetailLoading] = useState<number | null>(null);
  const [detailErrors, setDetailErrors] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);

  const load = async (s: 'all' | 'current' = scope) => {
    setLoading(true);
    try {
      const res = await api.journal(s === 'current' ? repo : undefined, 300);
      setEntries(res.entries);
    } catch (e) {
      toast.error('读取操作日志失败', errorDetail(e) || errorText(e));
      setEntries([]);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(scope); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision, scope]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (entries || []).filter((e) => {
      if (mutatingOnly && !e.mutating) return false;
      if (!q) return true;
      return e.command.toLowerCase().includes(q) || e.repo.toLowerCase().includes(q) || (e.stdout || '').toLowerCase().includes(q) || (e.stderr || '').toLowerCase().includes(q);
    });
  }, [entries, query, mutatingOnly]);

  const loadDetail = async (id: number) => {
    setDetailLoading(id);
    setDetailErrors((prev) => { if (!(id in prev)) return prev; const next = { ...prev }; delete next[id]; return next; });
    try {
      const res = await api.journalEntry(id);
      setDetails((prev) => ({ ...prev, [id]: res.entry }));
    } catch (e) {
      setDetailErrors((prev) => ({ ...prev, [id]: errorDetail(e) || errorText(e) }));
    } finally { setDetailLoading((cur) => (cur === id ? null : cur)); }
  };

  const toggle = (id: number) => {
    if (expanded === id) { setExpanded(null); return; }
    setExpanded(id);
    if (!details[id] && detailLoading !== id) void loadDetail(id);
  };

  const clear = async () => {
    const ok = await confirm({
      title: '清空操作日志',
      message: '将删除 GitAtlas 记录的全部 Git 命令历史（包括所有仓库的只读与写操作记录）。这不会影响仓库本身或 Git 的 reflog。',
      confirmLabel: '清空日志',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.clearJournal();
      setEntries([]);
      setExpanded(null);
      setDetails({});
      setDetailErrors({});
      setDetailLoading(null);
      toast.success('操作日志已清空');
    } catch (e) {
      toast.error('清空日志失败', errorDetail(e) || errorText(e));
    } finally { setBusy(false); }
  };

  const copyCmd = async (e: JournalSummaryEntry) => {
    await copyText(e.command);
    toast.info('已复制命令', e.command);
  };

  const list = entries ?? [];
  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="seg" role="tablist" aria-label="日志范围">
            <button type="button" role="tab" aria-selected={scope === 'current'} className={'seg__btn' + (scope === 'current' ? ' is-active' : '')} onClick={() => setScope('current')}>当前仓库</button>
            <button type="button" role="tab" aria-selected={scope === 'all'} className={'seg__btn' + (scope === 'all' ? ' is-active' : '')} onClick={() => setScope('all')}>全部仓库</button>
          </div>
          <div className="search-box" style={{ flex: 1, minWidth: 180, maxWidth: 360 }}>
            <Search size={13} />
            <input className="input input--sm" placeholder="筛选命令 / 摘要输出 / 仓库…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="筛选日志" />
          </div>
          <label className="check" title="只显示会修改仓库状态的命令（提交、合并、重置、推送等）">
            <input type="checkbox" checked={mutatingOnly} onChange={(e) => setMutatingOnly(e.target.checked)} /> 仅写操作
          </label>
          <span className="spacer" />
          <span className="muted small">{filtered.length} / {list.length} 条</span>
          <button type="button" className="btn btn--sm" disabled={loading || busy} onClick={() => void load(scope)}><RefreshCw size={13} /> 刷新</button>
          <button type="button" className="btn btn--sm btn--danger" disabled={busy || list.length === 0} onClick={() => void clear()}><Trash2 size={13} /> 清空日志</button>
        </div>

        {loading && entries === null ? (
          <div className="center-load"><Spinner /> 读取操作日志…</div>
        ) : list.length === 0 ? (
          <EmptyState icon={<Terminal size={22} />} title="还没有操作日志"
            desc="在 GitAtlas 中执行刷新、提交、分支、合并、推送等操作后，对应的 Git 命令会自动记录在这里。" />
        ) : filtered.length === 0 ? (
          <EmptyState icon={<Search size={22} />} title="没有匹配的日志" desc="换一个关键词，或取消「仅写操作」筛选。完整输出可在展开条目后查看。" />
        ) : (
          <div className="journal panel-enter">
            {filtered.map((e) => {
              const open = expanded === e.id;
              const full = details[e.id];
              const loadingDetail = detailLoading === e.id;
              const detailError = detailErrors[e.id];
              return (
                <div key={e.id} className="journal-entry">
                  <div className={'journal-row' + (open ? ' is-open' : '') + (e.mutating ? ' is-mutating' : '')} role="button" tabIndex={0}
                    aria-expanded={open}
                    onClick={() => toggle(e.id)}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(e.id); } }}>
                    <ChevronRight size={13} className={'journal-chevron' + (open ? ' is-open' : '')} />
                    <span className="journal-row__time" title={fmtDate(e.time)}>{fmtClock(e.time)}</span>
                    {e.exitCode === 0 ? <CheckCircle2 size={13} style={{ color: 'var(--accent)', flex: 'none' }} aria-label="成功" /> : <XCircle size={13} style={{ color: 'var(--red)', flex: 'none' }} aria-label="失败" />}
                    <span className="journal-row__cmd" title={e.command}>{e.command}</span>
                    {e.mutating && <span className="badge badge--amber">写</span>}
                    <span className="journal-row__repo" title={e.repo}>{basename(e.repo)}</span>
                    <span className="journal-row__dur" title={'耗时 ' + fmtDuration(e.durationMs)}>{e.exitCode === 0 ? fmtDuration(e.durationMs) : '失败 ' + e.exitCode}</span>
                  </div>
                  <Collapse open={open}>
                    <div className="journal-detail">
                      <div className="journal-detail__label">执行时间 · 仓库</div>
                      <div>{fmtDate(e.time)} · <span className="mono">{e.repo}</span></div>
                      <div className="journal-detail__label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        完整命令
                        <button type="button" className="btn btn--sm btn--ghost" onClick={(ev) => { ev.stopPropagation(); void copyCmd(e); }}><Copy size={11} /> 复制</button>
                      </div>
                      <div className="journal-detail__cmd">$ {e.command}</div>
                      <div className="journal-detail__label">退出码与耗时</div>
                      <div>exit code {e.exitCode} · {fmtDuration(e.durationMs)}{e.mutating ? ' · 写操作' : ' · 只读'}</div>
                      {loadingDetail && !full ? (
                        <div className="journal-detail__loading"><Spinner size={12} /> 正在读取完整输出…</div>
                      ) : detailError && !full ? (
                        <div className="journal-detail__error">
                          <AlertTriangle size={12} /> 读取完整输出失败：{detailError}
                          <button type="button" className="btn btn--sm btn--ghost" onClick={(ev) => { ev.stopPropagation(); void loadDetail(e.id); }}><RotateCw size={11} /> 重试</button>
                        </div>
                      ) : full ? (
                        <>
                          {full.stdout && (
                            <>
                              <div className="journal-detail__label">stdout</div>
                              <pre className="journal-detail__out">{full.stdout}</pre>
                            </>
                          )}
                          {full.stderr && (
                            <>
                              <div className="journal-detail__label" style={{ color: full.exitCode === 0 ? undefined : 'var(--red)' }}>stderr</div>
                              <pre className="journal-detail__out" style={{ color: full.exitCode === 0 ? undefined : 'var(--red)' }}>{full.stderr}</pre>
                            </>
                          )}
                          {!full.stdout && !full.stderr && <div className="muted">（无输出）</div>}
                          {full.outputTruncated && <div className="journal-detail__more">原始输出过长，已截断保存（仅保留前 20000 字符）。</div>}
                        </>
                      ) : !e.stdout && !e.stderr ? (
                        <div className="muted">（无输出）</div>
                      ) : null}
                    </div>
                  </Collapse>
                </div>
              );
            })}
          </div>
        )}
        <div className="tool-note" style={{ margin: '0 14px 14px' }}>
          <AlertTriangle size={12} /> 日志显示的是 GitAtlas 进程内执行的命令记录（并非 shell 历史）。列表只加载摘要输出，展开条目时才读取完整输出；清空日志不会撤销任何已经发生的 Git 操作。命令可能包含提交信息等文本，分享截图前请注意隐私。
        </div>
      </div>
    </div>
  );
}
