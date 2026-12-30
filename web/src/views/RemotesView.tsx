import { useEffect, useState } from 'react';
import {
  Cloud, Plus, RefreshCw, Download, Upload, ArrowUp, ArrowDown, MoreHorizontal, Pencil, Trash2,
  Copy as CopyIcon, Link2, GitBranch, AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Settings2,
} from 'lucide-react';
import type { RemoteInfo, PullInput, PushInput } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { Collapse, EmptyState, Spinner } from '../components/ui';
import { copyText } from '../lib/format';

export default function RemotesView({ repo, info, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [remotes, setRemotes] = useState<RemoteInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<{ remote: RemoteInfo; push?: boolean } | null>(null);
  const [renameTarget, setRenameTarget] = useState<RemoteInfo | null>(null);
  const [delBranchTarget, setDelBranchTarget] = useState<RemoteInfo | null>(null);
  // 拉取 / 推送弹窗预选的远端；null 表示弹窗关闭。
  const [pullFor, setPullFor] = useState<string | null>(null);
  const [pushFor, setPushFor] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listRemotes(repo);
      setRemotes(res.remotes);
    } catch (e) {
      toast.error('读取远端列表失败', errorDetail(e) || errorText(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const upstreamRemote = info.upstream ? info.upstream.split('/')[0] : null;

  const run = async (key: string, fn: () => Promise<{ ok: boolean; conflicted?: boolean; output: string; message?: string }>, okTitle: string, failTitle: string) => {
    setBusy(key);
    try {
      const res = await fn();
      if (res.conflicted) toast.info(okTitle + ' — 出现冲突', '请前往「冲突解决」处理冲突，然后继续或中止操作。');
      else toast.success(okTitle, res.message || undefined);
      refresh();
      void load();
    } catch (e) {
      toast.error(failTitle, errorDetail(e) || errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const fetchOne = (r: RemoteInfo) => run('fetch:' + r.name, () => api.fetchRemote(repo, r.name, true), '已获取 ' + r.name, '获取远端失败');
  const fetchAll = () => run('fetch:*', () => api.fetchRemote(repo, undefined, true), '已获取全部远端', '获取远端失败');

  const pullDirect = (r: RemoteInfo) => run(
    'pull:' + r.name,
    () => api.pull(repo, { remote: r.name, branch: info.upstream ? undefined : (info.branch || undefined), mode: 'merge', autostash: true }),
    '已从 ' + r.name + ' 拉取最新提交',
    '拉取失败',
  );
  const pushDirect = (r: RemoteInfo) => run(
    'push:' + r.name,
    () => api.push(repo, { remote: r.name, branch: info.branch || undefined, setUpstream: !info.upstream, forceWithLease: false, tags: false }),
    '已推送' + (info.branch ? ' ' + info.branch : '') + ' 到 ' + r.name + (info.upstream ? '' : '（已设置上游）'),
    '推送失败',
  );
  // 只有一个远端且不是游离 HEAD 时直接执行；否则打开弹窗让用户选择远端 / 分支 / 策略。
  const startPull = (r?: RemoteInfo) => {
    if (remotes && remotes.length === 1 && !info.detached) { void pullDirect(remotes[0]); return; }
    setPullFor(r?.name || upstreamRemote || (remotes?.[0]?.name ?? ''));
  };
  const startPush = (r?: RemoteInfo) => {
    if (remotes && remotes.length === 1 && !info.detached) { void pushDirect(remotes[0]); return; }
    setPushFor(r?.name || upstreamRemote || (remotes?.[0]?.name ?? ''));
  };

  const remove = async (r: RemoteInfo) => {
    const ok = await confirm({
      title: '移除远端',
      message: '将移除远端 ' + r.name + ' 的配置及其远程跟踪分支引用（git remote remove ' + r.name + '）。不会删除服务器上的仓库。',
      confirmLabel: '移除远端',
      danger: true,
    });
    if (!ok) return;
    await run('rm:' + r.name, () => api.removeRemote(repo, r.name), '已移除远端 ' + r.name, '移除远端失败');
  };

  const rename = async (v: string) => {
    if (!renameTarget) return;
    try {
      const res = await api.renameRemote(repo, renameTarget.name, v.trim());
      toast.success('已重命名远端', res.message || undefined);
      setRenameTarget(null);
      refresh();
      void load();
    } catch (e) {
      toast.error('重命名远端失败', errorDetail(e) || errorText(e));
      throw e;
    }
  };

  return (
    <div className="view-stack">
      <div className="card">
        <div className="card__head">
          <div>
            <div className="card__title"><GitBranch size={15} /> 当前分支同步状态</div>
            <div className="card__sub">拉取、推送与获取都围绕当前分支进行；也可以对每个远端单独操作。</div>
          </div>
          <div className="topbar__actions">
            <button type="button" className="btn btn--sm" onClick={() => void fetchAll()} disabled={busy !== null || !remotes || remotes.length === 0} title="git fetch --all --prune">
              {busy === 'fetch:*' ? <Spinner size={13} /> : <Download size={13} />} 获取全部
            </button>
            <button type="button" className="btn btn--sm" onClick={() => startPull()} disabled={!remotes || remotes.length === 0 || busy !== null} title={remotes && remotes.length === 1 ? 'git pull ' + remotes[0].name : 'git pull（选择远端与策略）'}>
              {remotes && remotes.length === 1 && busy === 'pull:' + remotes[0].name ? <Spinner size={13} /> : <ArrowDownToLine size={13} />} {remotes && remotes.length === 1 ? '拉取' : '拉取…'}
            </button>
            <button type="button" className="btn btn--sm btn--primary" onClick={() => startPush()} disabled={!remotes || remotes.length === 0 || busy !== null} title={remotes && remotes.length === 1 ? 'git push ' + remotes[0].name : 'git push（选择远端、分支与选项）'}>
              {remotes && remotes.length === 1 && busy === 'push:' + remotes[0].name ? <Spinner size={13} /> : <ArrowUpFromLine size={13} />} {remotes && remotes.length === 1 ? '推送' : '推送…'}
            </button>
          </div>
        </div>
        <div className="card__body">
          <div className="sync-grid">
            <div className="sync-stat">
              <div className="sync-stat__label">当前分支</div>
              <div className="sync-stat__value mono">{info.detached ? 'HEAD (detached)' : (info.branch || '—')}</div>
              <div className="sync-stat__sub">{info.isEmpty ? '尚无提交' : (info.lastCommit ? info.lastCommit.subject : '')}</div>
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">跟踪的上游</div>
              <div className="sync-stat__value mono">{info.upstream || '未设置上游'}</div>
              <div className="sync-stat__sub">{info.upstream ? '推送与拉取默认使用该远端分支' : '首次推送时可勾选「设置上游」'}</div>
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">领先 <ArrowUp size={11} /> / 落后 <ArrowDown size={11} /></div>
              <div className="sync-stat__value"><span key={'ahead-' + info.ahead} className="stat-add num-pop">↑ {info.ahead}</span> <span key={'behind-' + info.behind} className="stat-del num-pop" style={{ color: 'var(--amber)' }}>↓ {info.behind}</span></div>
              <div className="sync-stat__sub">{!info.upstream ? '无法比较：没有上游' : info.ahead === 0 && info.behind === 0 ? '与上游完全同步' : info.ahead > 0 && info.behind > 0 ? '已分叉：本地与上游各有新提交' : info.ahead > 0 ? '有本地提交尚未推送' : '上游有提交尚未拉取'}</div>
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">远端数量</div>
              <div className="sync-stat__value"><span key={'remotes-' + (remotes?.length ?? -1)} className="num-pop">{remotes?.length ?? '—'}</span></div>
              <div className="sync-stat__sub">{info.operation ? '有进行中的 ' + info.operation.label + ' 操作' : '工作区就绪'}</div>
            </div>
          </div>
          <Collapse open={!!info.upstream && (info.ahead > 0 || info.behind > 0)}>
            {info.upstream && (info.ahead > 0 || info.behind > 0) && (
              <div className="warn-box" style={{ marginTop: 12 }}>
                <AlertTriangle size={14} />
                <span>
                  {info.ahead > 0 && info.behind > 0
                    ? '当前分支与上游已分叉：建议先拉取（可选择 merge 或 rebase），再推送；强制推送前请确认不会覆盖他人提交。'
                    : info.behind > 0 ? '上游有新的提交，建议先拉取再继续工作。' : '本地有尚未推送的提交，可以点击「推送…」发布到远端。'}
                </span>
              </div>
            )}
          </Collapse>
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <div>
            <div className="card__title"><Cloud size={15} /> 远程仓库</div>
            <div className="card__sub">远端用于交换提交：可以是 GitHub / GitLab 地址，也可以是本地的裸仓库路径。</div>
          </div>
          <button type="button" className="btn btn--sm btn--primary" onClick={() => setAddOpen(true)}><Plus size={13} /> 添加远端</button>
        </div>
        {loading && !remotes ? (
          <div className="center-load"><Spinner /> 读取远端…</div>
        ) : !remotes || remotes.length === 0 ? (
          <EmptyState icon={<Cloud size={22} />} title="还没有配置远端"
            desc="添加一个远端（例如 origin），就可以 fetch / pull / push，把本地仓库与远端同步起来。">
            <button type="button" className="btn btn--primary" onClick={() => setAddOpen(true)}><Plus size={14} /> 添加远端</button>
            <button type="button" className="btn" onClick={() => refresh()}><RefreshCw size={14} /> 刷新</button>
          </EmptyState>
        ) : (
          <div className="panel-enter">
            {remotes.map((r) => {
              const isUpstream = upstreamRemote === r.name;
              return (
                <div key={r.name} className="list-row">
                  <div className={'list-row__icon' + (isUpstream ? ' list-row__icon--green' : ' list-row__icon--blue')}><Cloud size={16} /></div>
                  <div className="list-row__main">
                    <div className="list-row__title">
                      <span className="list-row__name mono">{r.name}</span>
                      {isUpstream && <span className="badge badge--green">当前上游</span>}
                      {r.pushUrl && r.pushUrl !== r.fetchUrl && <span className="badge badge--muted">独立推送地址</span>}
                    </div>
                    <div className="list-row__sub">
                      <span className="remote-url mono" title={r.fetchUrl}><Link2 size={11} /> {r.fetchUrl}</span>
                      {r.pushUrl && r.pushUrl !== r.fetchUrl && <span className="remote-url mono" title={r.pushUrl}>push: {r.pushUrl}</span>}
                    </div>
                  </div>
                  <div className="list-row__actions">
                    <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void fetchOne(r)} title="git fetch --prune">
                      {busy === 'fetch:' + r.name ? <Spinner size={12} /> : <Download size={13} />} 获取
                    </button>
                    <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => startPull(r)} title={'从 ' + r.name + ' 拉取'}>
                      {busy === 'pull:' + r.name ? <Spinner size={12} /> : <ArrowDownToLine size={13} />} 拉取
                    </button>
                    <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => startPush(r)} title={'推送到 ' + r.name}>
                      {busy === 'push:' + r.name ? <Spinner size={12} /> : <ArrowUpFromLine size={13} />} 推送
                    </button>
                    <Menu
                      label={'远端 ' + r.name + ' 的更多操作'}
                      trigger={<MoreHorizontal size={14} />}
                      items={[
                        { label: '复制地址', icon: <CopyIcon size={13} />, onClick: () => { void copyText(r.fetchUrl); toast.success('已复制远端地址'); } },
                        { label: '修改获取地址（fetch URL）…', icon: <Pencil size={13} />, onClick: () => setEditTarget({ remote: r, push: false }) },
                        { label: '修改推送地址（push URL）…', icon: <Settings2 size={13} />, onClick: () => setEditTarget({ remote: r, push: true }) },
                        { label: '重命名远端…', icon: <Pencil size={13} />, onClick: () => setRenameTarget(r) },
                        { label: '删除远端分支…', icon: <Trash2 size={13} />, danger: true, onClick: () => setDelBranchTarget(r) },
                        'sep',
                        { label: '移除远端', icon: <Trash2 size={13} />, danger: true, onClick: () => void remove(r) },
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {addOpen && (
        <RemoteEditModal
          title="添加远端"
          hint="远端名称常用 origin；地址支持 https://、git@ 形式或本地路径。"
          submitLabel="添加远端"
          initialName=""
          initialUrl=""
          onSubmit={async (name, url) => {
            const res = await api.addRemote(repo, name, url);
            toast.success('已添加远端 ' + name, res.message || undefined);
            setAddOpen(false);
            refresh();
            void load();
          }}
          onClose={() => setAddOpen(false)}
        />
      )}

      {editTarget && (
        <RemoteEditModal
          title={(editTarget.push ? '修改推送地址 · ' : '修改获取地址 · ') + editTarget.remote.name}
          hint={editTarget.push ? '该地址仅用于推送（git remote set-url --push ' + editTarget.remote.name + ' <url>）。' : 'git remote set-url ' + editTarget.remote.name + ' <url>'}
          submitLabel="保存地址"
          initialName={editTarget.remote.name}
          initialUrl={editTarget.push ? editTarget.remote.pushUrl : editTarget.remote.fetchUrl}
          allowNameEdit={false}
          onSubmit={async (_name, url) => {
            const target = editTarget;
            const res = await api.setRemoteUrl(repo, target.remote.name, url, target.push);
            toast.success('已更新远端地址', res.message || undefined);
            setEditTarget(null);
            refresh();
            void load();
          }}
          onClose={() => setEditTarget(null)}
        />
      )}

      {renameTarget && (
        <PromptModal
          title={'重命名远端 · ' + renameTarget.name}
          label="新的远端名称"
          initial={renameTarget.name}
          confirmLabel="重命名"
          hint={`所有远程跟踪分支引用会同步改名（例如 ${renameTarget.name}/main → 新名称/main）。`}
          validate={(v) => (!v ? '名称不能为空' : /\s/.test(v) ? '名称不能包含空白字符' : v === renameTarget.name ? '名称未变化' : null)}
          onSubmit={rename}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {delBranchTarget && (
        <PromptModal
          title={'删除远端分支 · ' + delBranchTarget.name}
          label="要删除的远端分支名"
          placeholder="例如 feature/old"
          confirmLabel="删除远端分支"
          danger
          hint={'将执行 git push ' + delBranchTarget.name + ' --delete <branch>。删除会影响所有协作者，且通常不可恢复；本地同名分支不受影响。'}
          validate={(v) => (!v ? '请输入分支名' : /\s/.test(v) ? '分支名不能包含空白字符' : v === 'HEAD' ? '不能用 HEAD 作为要删除的分支名' : null)}
          onSubmit={async (v) => {
            try {
              await api.push(repo, { remote: delBranchTarget.name, branch: v.trim(), delete: true });
              toast.success('已删除远端分支 ' + v.trim());
              setDelBranchTarget(null);
              refresh();
              void load();
            } catch (e) {
              toast.error('删除远端分支失败', errorDetail(e) || errorText(e));
              throw e;
            }
          }}
          onClose={() => setDelBranchTarget(null)}
        />
      )}

      {pullFor !== null && remotes && remotes.length > 0 && (
        <PullModal
          remotes={remotes}
          defaultRemote={upstreamRemote || remotes[0].name}
          initialRemote={pullFor || undefined}
          defaultBranch={info.upstream ? info.upstream.split('/').slice(1).join('/') : (info.branch || '')}
          currentBranch={info.branch || ''}
          onClose={() => setPullFor(null)}
          onPull={async (input) => {
            setPullFor(null);
            await run('pull', () => api.pull(repo, input), '拉取完成', '拉取失败');
          }}
        />
      )}

      {pushFor !== null && remotes && remotes.length > 0 && (
        <PushModal
          remotes={remotes}
          defaultRemote={upstreamRemote || remotes[0].name}
          initialRemote={pushFor || undefined}
          defaultBranch={info.branch || ''}
          hasUpstream={!!info.upstream}
          onClose={() => setPushFor(null)}
          onPush={async (input) => {
            setPushFor(null);
            await run('push', () => api.push(repo, input), '推送完成', '推送失败');
          }}
        />
      )}
    </div>
  );
}

function RemoteEditModal(props: {
  title: string;
  hint?: string;
  submitLabel: string;
  initialName: string;
  initialUrl: string;
  allowNameEdit?: boolean;
  allowEmptyUrl?: boolean;
  onSubmit: (name: string, url: string) => Promise<void>;
  onClose: () => void;
}) {
  const { title, hint, submitLabel, initialName, initialUrl, allowNameEdit = true, allowEmptyUrl, onSubmit, onClose } = props;
  const [name, setName] = useState(initialName);
  const [url, setUrl] = useState(initialUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const n = name.trim();
    const u = url.trim();
    if (allowNameEdit && !n) { setError('请输入远端名称'); return; }
    if (allowNameEdit && /\s/.test(n)) { setError('远端名称不能包含空白字符'); return; }
    if (!u && !allowEmptyUrl) { setError('请输入远端地址'); return; }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(n, u);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={title} icon={<Cloud size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner size={13} />} {submitLabel}</button></>}>
      <div className="form-col">
        {allowNameEdit && (
          <div className="field">
            <label className="field__label" htmlFor="remote-name">远端名称</label>
            <input id="remote-name" className="input input--mono" autoFocus placeholder="origin" value={name} onChange={(e) => { setName(e.target.value); setError(null); }} disabled={busy} />
          </div>
        )}
        <div className="field">
          <label className="field__label" htmlFor="remote-url">远端地址（URL）</label>
          <input id="remote-url" className={'input input--mono' + (allowNameEdit ? '' : '')} autoFocus={!allowNameEdit} placeholder="https://github.com/user/repo.git 或本地裸仓库路径" value={url} onChange={(e) => { setUrl(e.target.value); setError(null); }} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} disabled={busy} />
          {hint && <div className="field__hint">{hint}</div>}
        </div>
        {error && <div className="warn-box warn-box--red" style={{ fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}

function PullModal(props: { remotes: RemoteInfo[]; defaultRemote: string; initialRemote?: string; defaultBranch: string; currentBranch: string; onClose: () => void; onPull: (input: Omit<PullInput, 'repo'>) => Promise<void> }) {
  const { remotes, defaultRemote, initialRemote, defaultBranch, currentBranch, onClose, onPull } = props;
  const [remote, setRemote] = useState(initialRemote || defaultRemote);
  const [branch, setBranch] = useState(defaultBranch);
  const [mode, setMode] = useState<PullInput['mode']>('ff-only');
  const [autostash, setAutostash] = useState(true);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await onPull({ remote, branch: branch.trim() || undefined, mode, autostash });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="拉取远端更新" icon={<ArrowDownToLine size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy ? <Spinner size={13} /> : <Download size={13} />} 拉取</button></>}>
      <div className="form-col">
        <div className="form-grid">
          <div className="field">
            <label className="field__label" htmlFor="pull-remote">远端</label>
            <select id="pull-remote" className="select" value={remote} onChange={(e) => setRemote(e.target.value)} disabled={busy}>
              {remotes.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label className="field__label" htmlFor="pull-branch">远端分支（可选）</label>
            <input id="pull-branch" className="input input--mono" placeholder={currentBranch || '留空跟随上游'} value={branch} onChange={(e) => setBranch(e.target.value)} disabled={busy} />
          </div>
        </div>
        <div className="field">
          <div className="field__label">合并方式</div>
          <div className="stack stack--sm">
            <label className="check"><input type="radio" name="pull-mode" checked={mode === 'ff-only'} onChange={() => setMode('ff-only')} disabled={busy} /> 仅快进（--ff-only）：不能快进时直接失败，最安全</label>
            <label className="check"><input type="radio" name="pull-mode" checked={mode === 'merge'} onChange={() => setMode('merge')} disabled={busy} /> 合并（--no-rebase）：创建合并提交，可能产生冲突</label>
            <label className="check"><input type="radio" name="pull-mode" checked={mode === 'rebase'} onChange={() => setMode('rebase')} disabled={busy} /> 变基（--rebase）：把本地提交重放到远端更新之上</label>
          </div>
        </div>
        <label className="check"><input type="checkbox" checked={autostash} onChange={(e) => setAutostash(e.target.checked)} disabled={busy} /> 拉取前自动储藏未提交的更改（--autostash），完成后恢复</label>
        <div className="field__hint">将执行 git pull {mode === 'ff-only' ? '--ff-only' : mode === 'merge' ? '--no-rebase' : '--rebase'}{autostash ? ' --autostash' : ''} {remote}{branch.trim() ? ' ' + branch.trim() : ''}</div>
      </div>
    </Modal>
  );
}

function PushModal(props: { remotes: RemoteInfo[]; defaultRemote: string; initialRemote?: string; defaultBranch: string; hasUpstream: boolean; onClose: () => void; onPush: (input: Omit<PushInput, 'repo'>) => Promise<void> }) {
  const { remotes, defaultRemote, initialRemote, defaultBranch, hasUpstream, onClose, onPush } = props;
  const [remote, setRemote] = useState(initialRemote || defaultRemote);
  const [branch, setBranch] = useState(defaultBranch);
  const [setUpstream, setSetUpstream] = useState(!hasUpstream);
  const [forceWithLease, setForceWithLease] = useState(false);
  const [tags, setTags] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await onPush({ remote, branch: branch.trim() || undefined, setUpstream, forceWithLease, tags });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="推送到远端" icon={<ArrowUpFromLine size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className={'btn ' + (forceWithLease ? 'btn--danger-solid' : 'btn--primary')} onClick={() => void submit()} disabled={busy || !branch.trim()}>{busy ? <Spinner size={13} /> : <Upload size={13} />} {forceWithLease ? '强制推送' : '推送'}</button></>}>
      <div className="form-col">
        <div className="form-grid">
          <div className="field">
            <label className="field__label" htmlFor="push-remote">远端</label>
            <select id="push-remote" className="select" value={remote} onChange={(e) => setRemote(e.target.value)} disabled={busy}>
              {remotes.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
            </select>
          </div>
          <div className="field">
            <label className="field__label" htmlFor="push-branch">要推送的分支</label>
            <input id="push-branch" className="input input--mono" value={branch} onChange={(e) => setBranch(e.target.value)} disabled={busy} />
          </div>
        </div>
        <label className="check"><input type="checkbox" checked={setUpstream} onChange={(e) => setSetUpstream(e.target.checked)} disabled={busy} /> 设置上游跟踪（-u / --set-upstream）</label>
        <label className="check"><input type="checkbox" checked={forceWithLease} onChange={(e) => setForceWithLease(e.target.checked)} disabled={busy} /> 强制推送但带租约保护（--force-with-lease）</label>
        <label className="check"><input type="checkbox" checked={tags} onChange={(e) => setTags(e.target.checked)} disabled={busy} /> 同时推送所有标签（--tags）</label>
        <Collapse open={forceWithLease}>
          {forceWithLease && <div className="warn-box warn-box--red"><AlertTriangle size={14} /><span>强制推送会重写远端历史；请确认没有其他人基于旧提交工作。</span></div>}
        </Collapse>
        <div className="field__hint">将执行 git push {setUpstream ? '-u ' : ''}{forceWithLease ? '--force-with-lease ' : ''}{tags ? '--tags ' : ''}{remote} {branch.trim() || 'HEAD'}（删除远端分支请到对应远端的「更多」菜单）</div>
      </div>
    </Modal>
  );
}
