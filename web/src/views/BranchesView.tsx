import { useEffect, useMemo, useState } from 'react';
import {
  GitBranch, Plus, RefreshCw, Search, GitMerge, GitPullRequest, Trash2, Pencil, Check, MoreHorizontal,
  ArrowUp, ArrowDown, AlertTriangle, Globe, Copy as CopyIcon,
} from 'lucide-react';
import type { BranchInfo, BranchesResult } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { Collapse, EmptyState, Spinner } from '../components/ui';
import { relTime, fmtDate, copyText } from '../lib/format';

export default function BranchesView({ repo, info, revision, refresh }: ViewProps) {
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

  const run = async (key: string, fn: () => Promise<{ ok: boolean; conflicted?: boolean; output: string; message?: string }>, okTitle: string, failTitle: string) => {
    setBusyName(key);
    try {
      const res = await fn();
      if (res.conflicted) toast.info(okTitle + ' — 出现冲突', '请前往「冲突解决」处理冲突，然后继续或中止操作。');
      else toast.success(okTitle, res.message || undefined);
      refresh();
      void load();
    } catch (e) {
      toast.error(failTitle, errorDetail(e) || errorText(e));
    } finally {
      setBusyName(null);
    }
  };

  const checkout = (b: BranchInfo) => run('co:' + b.name, () => api.checkoutBranch(repo, b.isRemote ? b.name : b.name), '已切换到 ' + b.name, '切换分支失败');

  const rebaseOnto = async (b: BranchInfo) => {
    const cur = current || 'HEAD';
    const ok = await confirm({
      title: '变基当前分支',
      message: '将把当前分支 ' + cur + ' 上的提交依次重放到 ' + b.name + ' 之上（git rebase ' + b.name + '）。\n这会重写 ' + cur + ' 的历史；若出现冲突，需在「冲突解决」页处理。',
      confirmLabel: '开始变基',
    });
    if (!ok) return;
    await run('rebase:' + b.name, () => api.rebaseBranch(repo, b.name), '已将 ' + cur + ' 变基到 ' + b.name, '变基失败');
  };

  const del = async (b: BranchInfo, force: boolean) => {
    const ok = await confirm({
      title: b.isRemote ? '删除远程分支' : '删除分支',
      message: b.isRemote
        ? '将从远端删除分支 ' + b.name + '（git push <remote> --delete <branch>）。此操作会影响协作者，且不可撤销。'
        : '将删除本地分支 ' + b.name + (force ? '（强制 -D）' : '（安全 -d，未合并时会失败）') + '。',
      confirmLabel: force ? '强制删除' : '删除分支',
      danger: true,
    });
    if (!ok) return;
    await run('del:' + b.name, () => api.deleteBranch(repo, b.name, { force, remote: b.isRemote }), '已删除分支 ' + b.name, '删除分支失败');
  };

  const delLocalFlow = async (b: BranchInfo) => {
    const ok = await confirm({ title: '删除本地分支', message: '将删除本地分支 ' + b.name + '（git branch -d）。如果它还没有被完全合并，Git 会拒绝删除。', confirmLabel: '删除分支', danger: true });
    if (!ok) return;
    setBusyName('del:' + b.name);
    try {
      await api.deleteBranch(repo, b.name, { force: false });
      toast.success('已删除分支 ' + b.name);
      refresh();
      void load();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setBusyName(null);
      if (/not fully merged|未合并|not merged/i.test(msg)) {
        const force = await confirm({ title: '分支尚未完全合并', message: '分支 ' + b.name + ' 包含尚未合并到当前分支的提交。强制删除（-D）会丢失这些提交的引用。确定强制删除吗？', confirmLabel: '强制删除 (-D)', danger: true });
        if (force) await run('del:' + b.name, () => api.deleteBranch(repo, b.name, { force: true }), '已强制删除分支 ' + b.name, '删除分支失败');
      } else {
        toast.error('删除分支失败', msg);
      }
    } finally {
      setBusyName(null);
    }
  };

  const rename = async (v: string) => {
    if (!renameTarget) return;
    try {
      const res = await api.renameBranch(repo, renameTarget.name, v.trim(), false);
      toast.success('已重命名为 ' + v.trim(), res.message || undefined);
      setRenameTarget(null);
      refresh();
      void load();
    } catch (e) {
      toast.error('重命名分支失败', errorDetail(e) || errorText(e));
      throw e;
    }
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
        <button type="button" className="icon-btn" title="刷新" onClick={() => { refresh(); void load(); }}><RefreshCw size={14} /></button>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setCreateOpen(true)}><Plus size={14} /> 新建分支</button>
      </div>

      {current && (
        <div className="info-box" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <GitBranch size={14} color="var(--accent-text)" />
          <span>当前分支：<strong className="mono">{current}</strong></span>
          {data?.detached && <span className="badge badge--amber">游离 HEAD</span>}
          {info.upstream && <span className="badge badge--muted">上游 {info.upstream}</span>}
          {info.ahead > 0 && <span key={'ahead-' + info.ahead} className="badge badge--blue num-pop"><ArrowUp size={10} /> {info.ahead} 领先</span>}
          {info.behind > 0 && <span key={'behind-' + info.behind} className="badge badge--amber num-pop"><ArrowDown size={10} /> {info.behind} 落后</span>}
          <span className="muted small">点击其他分支的「检出」即可切换工作区。</span>
        </div>
      )}

      <div className="card">
        {loading && !data ? (
          <div className="center-load"><Spinner /> 读取分支…</div>
        ) : filtered.length === 0 ? (
          <EmptyState icon={tab === 'local' ? <GitBranch size={22} /> : <Globe size={22} />}
            title={q ? '没有匹配的分支' : tab === 'local' ? '还没有本地分支' : '没有远程分支'}
            desc={q ? '换个关键词试试。' : tab === 'local' ? '创建你的第一个分支，或初始化提交后 Git 会自动生成默认分支。' : '先添加一个远端并执行 fetch，远程分支就会显示在这里。'} />
        ) : (
          <div key={tab} className="panel-enter">
            {filtered.map((b) => {
              const isCurrent = tab === 'local' && (b.current || b.name === current);
              const busy = busyName !== null && (busyName === 'co:' + b.name || busyName === 'del:' + b.name || busyName === 'rebase:' + b.name);
              return (
                <div key={(b.isRemote ? 'r:' : 'l:') + b.name} className={'list-row' + (isCurrent ? ' is-current' : '')}>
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
                      <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => void checkout(b)} title={b.isRemote ? (localNames.has(b.name.replace(/^[^/]+\//, '')) ? '本地已有同名分支，点击切换到它' : '检出并跟踪该远程分支') : '切换到该分支'}>
                        {b.isRemote ? (localNames.has(b.name.replace(/^[^/]+\//, '')) ? '检出' : '检出跟踪') : '检出'}
                      </button>
                    )}
                    {!b.isRemote && !isCurrent && (
                      <>
                        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setMergeTarget(b)} title={'合并 ' + b.name + ' 到当前分支'}><GitMerge size={13} /> 合并</button>
                        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void rebaseOnto(b)} title={'把当前分支变基到 ' + b.name}><GitPullRequest size={13} /> 变基</button>
                      </>
                    )}
                    {b.isRemote && (
                      <>
                        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setMergeTarget(b)} title={'合并 ' + b.name + ' 到当前分支'}><GitMerge size={13} /> 合并</button>
                        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void rebaseOnto(b)} title={'把当前分支变基到 ' + b.name}><GitPullRequest size={13} /> 变基</button>
                      </>
                    )}
                    <Menu
                      label={'分支 ' + b.name + ' 的更多操作'}
                      trigger={<MoreHorizontal size={14} />}
                      items={[
                        { label: '复制分支名', icon: <CopyIcon size={13} />, onClick: () => { void copyText(b.name); toast.success('已复制分支名'); } },
                        ...(!b.isRemote ? [
                          { label: '重命名…', icon: <Pencil size={13} />, onClick: () => setRenameTarget(b) } as const,
                          'sep' as const,
                          { label: '删除分支' + (isCurrent ? '（当前分支不可删）' : ''), icon: <Trash2 size={13} />, danger: true, disabled: isCurrent, onClick: () => void delLocalFlow(b) },
                        ] : [
                          'sep' as const,
                          { label: '删除远程分支', icon: <Trash2 size={13} />, danger: true, onClick: () => void del(b, false) },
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
              toast.success(input.checkout ? '已创建并切换到 ' + input.name : '已创建分支 ' + input.name, res.message || undefined);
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
          onMerge={async (opts) => {
            const name = mergeTarget.name;
            setMergeTarget(null);
            await run('merge:' + name, () => api.mergeBranch(repo, { branch: name, ...opts }), '已合并 ' + name + ' 到当前分支', '合并失败');
          }}
        />
      )}

      {renameTarget && (
        <PromptModal
          title="重命名分支"
          label="新的分支名称"
          initial={renameTarget.name}
          confirmLabel="重命名"
          hint={renameTarget.current ? '当前位于该分支，重命名会同步更新 HEAD。' : '其他开发者若已跟踪旧分支名，需要自行更新。'}
          validate={(v) => (!v ? '名称不能为空' : /\s/.test(v) ? '名称不能包含空白字符' : v === renameTarget.name ? '新名称与旧名称相同' : null)}
          onSubmit={rename}
          onClose={() => setRenameTarget(null)}
        />
      )}
    </div>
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
          <div className="field__hint">新分支将从所选提交开始。选择远程分支时会自动建立跟踪关系。</div>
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

function MergeModal(props: { target: BranchInfo; current: string; onClose: () => void; onMerge: (opts: { noFf?: boolean; squash?: boolean; message?: string }) => Promise<void> }) {
  const { target, current, onClose, onMerge } = props;
  const [noFf, setNoFf] = useState(false);
  const [squash, setSquash] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      await onMerge({ noFf, squash, message: message.trim() || undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={'合并分支到 ' + current} icon={<GitMerge size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner size={13} />} 合并</button></>}>
      <div className="form-col">
        <div className="info-box">
          将把 <strong className="mono">{target.name}</strong>（{target.shortSha}）合并进当前分支 <strong className="mono">{current}</strong>。
          {target.ahead > 0 && <span> 该分支有 {target.ahead} 个提交尚未合并。</span>}
        </div>
        <label className="check"><input type="checkbox" checked={noFf} onChange={(e) => setNoFf(e.target.checked)} disabled={busy || squash} /> 始终创建合并提交（--no-ff），即使可以快进</label>
        <label className="check"><input type="checkbox" checked={squash} onChange={(e) => setSquash(e.target.checked)} disabled={busy} /> 压缩合并（--squash）：把更改放入工作区，不创建合并提交，之后需自行提交</label>
        <div className="field">
          <label className="field__label" htmlFor="merge-msg">合并提交说明（可选）</label>
          <input id="merge-msg" className="input" placeholder="留空则使用默认合并说明" value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy || squash} />
        </div>
        <Collapse open={squash}><div className="warn-box"><AlertTriangle size={14} /><span>压缩合并不会自动提交，也不会记录合并关系；合并完成后请到「工作台」提交。</span></div></Collapse>
      </div>
    </Modal>
  );
}
