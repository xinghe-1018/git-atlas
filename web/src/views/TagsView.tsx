import { useEffect, useMemo, useState } from 'react';
import {
  Tag, Plus, RefreshCw, Search, Upload, Trash2, MoreHorizontal, Copy as CopyIcon, AlertTriangle, Cloud,
} from 'lucide-react';
import type { RemoteInfo, TagInfo } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { Collapse, EmptyState, Spinner, CopyButton } from '../components/ui';
import { relTime, fmtDate, copyText } from '../lib/format';
import type { ToastAction } from '../components/Toast';
import '../sync.css';

export default function TagsView({ repo, info, revision, refresh, navigate }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [tags, setTags] = useState<TagInfo[] | null>(null);
  const [remotes, setRemotes] = useState<RemoteInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [pushTarget, setPushTarget] = useState<TagInfo | 'all' | null>(null);
  const [pushRemote, setPushRemote] = useState('');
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
      const [t, r] = await Promise.all([api.listTags(repo), api.listRemotes(repo)]);
      setTags(t.tags);
      setRemotes(r.remotes);
    } catch (e) {
      setActionError({ error: e, retry: () => void load() });
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const filtered = useMemo(() => {
    const list = tags ?? [];
    const s = q.trim().toLowerCase();
    if (!s) return list;
    return list.filter((t) => t.name.toLowerCase().includes(s) || (t.message || '').toLowerCase().includes(s) || (t.subject || '').toLowerCase().includes(s));
  }, [tags, q]);

  const run = async (
    key: string,
    fn: () => Promise<{ ok: boolean; output: string; message?: string }>,
    okTitle: string,
    opts?: { action?: string; retry?: () => void },
  ) => {
    setBusy(key);
    setActionError(null);
    try {
      const res = await fn();
      const undo = opts?.action ? await buildUndo(opts.action) : undefined;
      toast.success(okTitle, res.message || undefined, undo);
      refresh();
      void load();
    } catch (e) {
      setActionError({ error: e, retry: opts?.retry });
    } finally {
      setBusy(null);
    }
  };

  const delLocal = async (t: TagInfo) => {
    const ok = await confirm({ title: '删除标签', message: '删除本地标签 ' + t.name + '。远端标签不受影响。', confirmLabel: '删除标签', danger: true });
    if (!ok) return;
    await run('del:' + t.name, () => api.deleteTag(repo, t.name), '已删除标签 ' + t.name, { action: 'tag-delete', retry: () => void delLocal(t) });
  };

  const delBoth = async (t: TagInfo, remote: string) => {
    const ok = await confirm({
      title: '删除远端标签（同时删除本地）',
      message: '删除本地和远端 ' + remote + ' 上的标签 ' + t.name + '。此操作不可撤销。',
      confirmLabel: '删除本地与远端标签',
      danger: true,
    });
    if (!ok) return;
    await run('delr:' + t.name, () => api.deleteTag(repo, t.name, remote), '已删除本地与远端标签 ' + t.name, { retry: () => void delBoth(t, remote) });
  };

  const pushTo = async (remote: string, t: TagInfo | 'all') => {
    await run(
      'push:' + (t === 'all' ? '*' : t.name),
      () => api.pushTag(repo, remote, t === 'all' ? undefined : t.name),
      t === 'all' ? '已推送全部标签到 ' + remote : '已推送标签 ' + t.name + ' 到 ' + remote,
      { retry: () => void pushTo(remote, t) },
    );
  };

  const openPush = (t: TagInfo | 'all') => {
    // 只有一个远端时无需选择，直接推送；多个远端才弹窗挑选。
    if (remotes.length === 1) {
      void pushTo(remotes[0].name, t);
      return;
    }
    setPushTarget(t);
    setPushRemote(info.upstream ? info.upstream.split('/')[0] : (remotes[0]?.name || ''));
  };

  const doPush = async () => {
    if (!pushTarget || !pushRemote) return;
    const target = pushTarget;
    const remote = pushRemote;
    setPushTarget(null);
    await pushTo(remote, target);
  };

  return (
    <div className="view-stack">
      {actionError && (
        <ErrorNextSteps error={actionError.error} repo={repo} onNavigate={navigate} onRetry={actionError.retry} onDone={() => { setActionError(null); refresh(); void load(); }} compact />
      )}
      <div className="toolbar">
        <div className="search-box" style={{ width: 240 }}>
          <Search size={14} />
          <input className="input input--sm" placeholder="筛选标签…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="筛选标签" />
        </div>
        <span className="spacer" />
        <button type="button" className="btn btn--sm" onClick={() => { refresh(); void load(); }}><RefreshCw size={13} /> 刷新</button>
        <button type="button" className="btn btn--sm" onClick={() => openPush('all')} disabled={remotes.length === 0 || !tags || tags.length === 0 || busy !== null} title={remotes.length === 1 ? 'git push ' + remotes[0].name + ' --tags' : '选择目标远端并推送全部标签'}>
          {busy === 'push:*' ? <Spinner size={12} /> : <Upload size={13} />} {remotes.length === 1 ? '推送全部标签' : '推送全部标签…'}
        </button>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => setCreateOpen(true)}><Plus size={14} /> 新建标签</button>
      </div>

      <Collapse open={!loading && remotes.length === 0}>
        {remotes.length === 0 && (
          <div className="warn-box">
            <AlertTriangle size={14} />
            <span>还没有配置远端，标签暂时只能保存在本地。到「远程仓库」添加远端后即可推送标签。</span>
          </div>
        )}
      </Collapse>

      <div className="card">
        {loading && !tags ? (
          <div className="center-load"><Spinner /> 读取标签…</div>
        ) : filtered.length === 0 ? (
          <EmptyState icon={<Tag size={22} />} title={q ? '没有匹配的标签' : '还没有标签'}>
            {!q && <button type="button" className="btn btn--primary" onClick={() => setCreateOpen(true)}><Plus size={14} /> 新建标签</button>}
          </EmptyState>
        ) : (
          <div className="panel-enter">
            {filtered.map((t) => (
              <div key={t.name} className="list-row">
                <div className="list-row__icon list-row__icon--amber"><Tag size={16} /></div>
                <div className="list-row__main">
                  <div className="list-row__title">
                    <span className="list-row__name mono">{t.name}</span>
                    {t.annotated ? <span className="badge badge--purple">附注标签</span> : <span className="badge badge--muted">轻量标签</span>}
                    <span className="sha" title={'指向提交 ' + t.sha}>{t.shortSha}</span>
                  </div>
                  <div className="list-row__sub">
                    {t.message && <span className="ellipsis" title={t.message}>“{t.message}”</span>}
                    {!t.message && t.subject && <span className="ellipsis" title={t.subject}>{t.subject}</span>}
                    {t.tagger && <span className="muted">· {t.tagger}</span>}
                    {t.date && <span className="muted" title={fmtDate(t.date)}>· {relTime(t.date)}</span>}
                  </div>
                </div>
                <div className="list-row__actions">
                  <CopyButton text={t.name} label="标签名" />
                  <button type="button" className="btn btn--sm" disabled={remotes.length === 0 || busy !== null} onClick={() => openPush(t)} title={'推送标签 ' + t.name}>{busy === 'push:' + t.name ? <Spinner size={12} /> : <Upload size={13} />} 推送</button>
                  <Menu
                    label={'标签 ' + t.name + ' 的更多操作'}
                    trigger={<MoreHorizontal size={14} />}
                    items={[
                      { label: '复制标签名', icon: <CopyIcon size={13} />, onClick: () => { void copyText(t.name); toast.success('已复制标签名'); } },
                      { label: '复制完整 SHA', icon: <CopyIcon size={13} />, onClick: () => { void copyText(t.sha); toast.success('已复制完整 SHA'); } },
                      { label: remotes.length === 1 ? '推送到 ' + remotes[0].name : '推送到远端…', icon: <Upload size={13} />, disabled: remotes.length === 0, onClick: () => openPush(t) },
                      ...(remotes.length > 0 ? remotes.map((r) => ({
                        label: '删除本地与远端标签（' + r.name + '）', icon: <Cloud size={13} />, danger: true, onClick: () => void delBoth(t, r.name),
                      })) : []),
                      'sep',
                      { label: '删除本地标签', icon: <Trash2 size={13} />, danger: true, onClick: () => void delLocal(t) },
                    ]}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {createOpen && (
        <CreateTagModal
          defaultTarget={info.branch || 'HEAD'}
          isAnnotatedPossible={!info.isEmpty}
          onClose={() => setCreateOpen(false)}
          onCreate={async (input) => {
            const res = await api.createTag(repo, input);
            const undo = await buildUndo('tag-create');
            toast.success('已创建标签 ' + input.name, res.message || undefined, undo);
            setActionError(null);
            setCreateOpen(false);
            refresh();
            void load();
          }}
        />
      )}

      {pushTarget && (
        <Modal title={pushTarget === 'all' ? '推送全部标签' : '推送标签 · ' + pushTarget.name} icon={<Upload size={15} />} onClose={() => setPushTarget(null)}
          footer={<><button type="button" className="btn btn--ghost" onClick={() => setPushTarget(null)}>取消</button><button type="button" className="btn btn--primary" onClick={() => void doPush()} disabled={!pushRemote || busy !== null}>{busy ? <Spinner size={13} /> : <Upload size={13} />} 推送</button></>}>
          <div className="form-col">
            <div className="field">
              <label className="field__label" htmlFor="tag-push-remote">目标远端</label>
              <select id="tag-push-remote" className="select" value={pushRemote} onChange={(e) => setPushRemote(e.target.value)}>
                {remotes.map((r) => <option key={r.name} value={r.name}>{r.name} · {r.fetchUrl}</option>)}
              </select>
            </div>
            <div className="info-box">
              将执行 <code className="mono">git push {pushRemote} {pushTarget === 'all' ? '--tags' : 'refs/tags/' + pushTarget.name}</code>
              {pushTarget === 'all' && <span>（推送本地全部标签）</span>}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function CreateTagModal(props: { defaultTarget: string; isAnnotatedPossible: boolean; onClose: () => void; onCreate: (input: { name: string; target?: string; message?: string; force?: boolean }) => Promise<void> }) {
  const { defaultTarget, onClose, onCreate } = props;
  const [name, setName] = useState('');
  const [target, setTarget] = useState(defaultTarget);
  const [message, setMessage] = useState('');
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const n = name.trim();
    if (!n) { setError('请输入标签名称'); return; }
    if (/\s/.test(n)) { setError('标签名称不能包含空白字符'); return; }
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name: n, target: target.trim() || undefined, message: message.trim() || undefined, force });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="新建标签" icon={<Tag size={15} />} onClose={() => { if (!busy) onClose(); }}
      footer={<><button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button><button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>{busy && <Spinner size={13} />} 创建标签</button></>}>
      <div className="form-col">
        <div className="form-grid">
          <div className="field">
            <label className="field__label" htmlFor="new-tag-name">标签名称</label>
            <input id="new-tag-name" className="input input--mono" autoFocus placeholder="例如 v1.0.0" value={name} onChange={(e) => { setName(e.target.value); setError(null); }} disabled={busy} />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="new-tag-target">指向（提交 / 分支 / 标签）</label>
            <input id="new-tag-target" className="input input--mono" placeholder="HEAD、分支名或 SHA" value={target} onChange={(e) => setTarget(e.target.value)} disabled={busy} />
          </div>
        </div>
        <div className="field">
          <label className="field__label" htmlFor="new-tag-message">标签说明（可选）</label>
          <textarea id="new-tag-message" className="textarea" rows={3} placeholder="留空 = 轻量标签；填写后 = 附注标签（git tag -a -m）" value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy} />
        </div>
        <label className="check"><input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} disabled={busy} /> 如果同名标签已存在则覆盖（-f）</label>
        {error && <div className="warn-box warn-box--red" style={{ fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}
