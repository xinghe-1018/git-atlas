import { useEffect, useState } from 'react';
import {
  Cloud, Plus, RefreshCw, Download, Upload, ArrowUp, ArrowDown, MoreHorizontal, Pencil, Trash2,
  Copy as CopyIcon, Link2, GitBranch, AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Settings2,
} from 'lucide-react';
import type { CommitSummary, PullInput, PushInput, RemoteInfo } from '@shared/types';
import { api, ApiError, errorText, errorDetail, type LfsInfo } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { PromptModal } from '../components/PromptModal';
import { Modal } from '../components/Modal';
import { Menu } from '../components/Menu';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { classifyError } from '../lib/errorGuide';
import { Collapse, EmptyState, Spinner } from '../components/ui';
import { copyText, relTime } from '../lib/format';
import '../sync.css';

type PushPayload = Omit<PushInput, 'repo'>;
type PullPayload = Omit<PullInput, 'repo'>;
interface SyncError { error: unknown; retry?: () => void; editRemote?: string }
interface UploadPreview {
  input: PushPayload;
  remote: string;
  branch: string;
  first: boolean;
  commits: CommitSummary[];
  total: number;
  hasMore: boolean;
  targetLabel: string;
}

export default function RemotesView({ repo, info, revision, refresh, navigate }: ViewProps) {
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
  const [syncError, setSyncError] = useState<SyncError | null>(null);
  const [upload, setUpload] = useState<UploadPreview | null>(null);
  const [lfs, setLfs] = useState<LfsInfo | null>(null);
  const [lfsBusy, setLfsBusy] = useState(false);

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

  useEffect(() => {
    let cancelled = false;
    api.lfs(repo)
      .then((res) => { if (!cancelled) setLfs(res); })
      .catch(() => { if (!cancelled) setLfs(null); });
    return () => { cancelled = true; };
  }, [repo, revision]);

  const upstreamRemote = info.upstream ? info.upstream.split('/')[0] : null;

  const executePull = async (input: PullPayload) => {
    const key = 'pull:' + (input.remote || '');
    setBusy(key);
    setSyncError(null);
    try {
      const res = await api.pull(repo, input);
      if (res.conflicted) {
        setSyncError({
          error: new ApiError(409, res.message || '拉取出现冲突', { detail: res.output }),
          retry: () => void executePull(input),
          editRemote: input.remote,
        });
      } else {
        toast.success('已从 ' + (input.remote || '远端') + ' 拉取最新内容', res.message || undefined);
      }
      refresh();
      void load();
    } catch (e) {
      setSyncError({ error: e, retry: () => void executePull(input), editRemote: input.remote });
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const executePush = async (input: PushPayload) => {
    const key = 'push:' + (input.remote || '');
    setBusy(key);
    setSyncError(null);
    try {
      const res = await api.push(repo, input);
      toast.success('已经上传到网上了。', res.message || undefined);
      setUpload(null);
      refresh();
      void load();
    } catch (e) {
      setUpload(null);
      setSyncError({ error: e, retry: () => void beginPush(input), editRemote: input.remote });
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const beginPush = async (raw: PushPayload) => {
    const branch = (raw.branch || info.branch || '').trim();
    const remote = raw.remote || upstreamRemote || remotes?.[0]?.name || 'origin';
    const upstreamBranch = info.upstream && upstreamRemote ? info.upstream.slice(upstreamRemote.length + 1) : '';
    const first = !info.upstream || remote !== upstreamRemote || branch !== upstreamBranch;
    const forceOrTags = Boolean(raw.forceWithLease || raw.tags);
    if (!first && info.ahead === 0 && !forceOrTags) {
      toast.info('没有需要上传的提交');
      return;
    }
    let commits: CommitSummary[] = [];
    let hasMore = false;
    try {
      if (first) {
        const res = await api.log(repo, { limit: 10 });
        commits = res.commits;
        hasMore = res.hasMore;
      } else if (info.ahead > 0) {
        const res = await api.compare(repo, info.upstream!, branch || info.branch || 'HEAD', 'branch');
        commits = res.commits.slice(0, 50);
        hasMore = res.commits.length > 50 || res.stats.commits > commits.length;
      }
    } catch {
      commits = [];
    }
    const input: PushPayload = { ...raw, remote, branch: branch || undefined };
    const total = first ? commits.length : info.ahead;
    setSyncError(null);
    setUpload({
      input,
      remote,
      branch: branch || '当前分支',
      first,
      commits,
      total,
      hasMore,
      targetLabel: remote + '/' + (branch || 'HEAD'),
    });
  };

  const run = async (
    key: string,
    fn: () => Promise<{ ok: boolean; output: string; message?: string }>,
    okTitle: string,
    retry?: () => void,
  ) => {
    setBusy(key);
    setSyncError(null);
    try {
      const res = await fn();
      toast.success(okTitle, res.message || undefined);
      refresh();
      void load();
    } catch (e) {
      setSyncError({ error: e, retry });
    } finally {
      setBusy(null);
    }
  };

  const fetchOne = (r: RemoteInfo) => run('fetch:' + r.name, () => api.fetchRemote(repo, r.name, true), '已获取 ' + r.name, () => void fetchOne(r));
  const fetchAll = () => run('fetch:*', () => api.fetchRemote(repo, undefined, true), '已获取全部远端', () => void fetchAll());

  const pullDirect = (r: RemoteInfo) => executePull({ remote: r.name, branch: info.upstream ? undefined : (info.branch || undefined), mode: 'merge', autostash: true });
  const pushDirect = (r: RemoteInfo) => beginPush({ remote: r.name, branch: info.branch || undefined, setUpstream: !info.upstream, forceWithLease: false, tags: false });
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
      message: '移除远端 ' + r.name + ' 及其远程跟踪分支。不会删除服务器上的仓库。',
      confirmLabel: '移除远端',
      danger: true,
    });
    if (!ok) return;
    await run('rm:' + r.name, () => api.removeRemote(repo, r.name), '已移除远端 ' + r.name, () => void remove(r));
  };

  const pullLfs = async () => {
    if (lfsBusy) return;
    setLfsBusy(true);
    try {
      const res = await api.lfsPull(repo);
      if (res.skipped) toast.info('没有 LFS 文件');
      else toast.success('已拉取 LFS 文件', res.message || undefined);
      refresh();
    } catch (e) {
      toast.error(errorText(e), errorDetail(e));
    } finally {
      setLfsBusy(false);
    }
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
      {syncError && (
        <div className="sync-error">
          <ErrorNextSteps
            error={syncError.error}
            repo={repo}
            onNavigate={navigate}
            onRetry={syncError.retry}
            onDone={() => { setSyncError(null); refresh(); void load(); }}
          />
          {classifyError(syncError.error).kind === 'auth' && remotes && remotes.length > 0 && (
            <div className="sync-error__extra">
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  const target = remotes.find((r) => r.name === syncError.editRemote) || remotes.find((r) => r.name === upstreamRemote) || remotes[0];
                  if (target) setEditTarget({ remote: target, push: true });
                }}
              >
                <Pencil size={13} /> 编辑远端地址
              </button>
            </div>
          )}
        </div>
      )}

      <div className="card">
        <div className="card__head">
          <div className="card__title"><GitBranch size={15} /> 当前分支同步状态</div>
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
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">跟踪的上游</div>
              <div className="sync-stat__value mono">{info.upstream || '未设置上游'}</div>
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">领先 <ArrowUp size={11} /> / 落后 <ArrowDown size={11} /></div>
              <div className="sync-stat__value"><span key={'ahead-' + info.ahead} className="stat-add num-pop">↑ {info.ahead}</span> <span key={'behind-' + info.behind} className="stat-del num-pop" style={{ color: 'var(--amber)' }}>↓ {info.behind}</span></div>
            </div>
            <div className="sync-stat">
              <div className="sync-stat__label">远端数量</div>
              <div className="sync-stat__value"><span key={'remotes-' + (remotes?.length ?? -1)} className="num-pop">{remotes?.length ?? '—'}</span></div>
            </div>
          </div>
          <Collapse open={!!info.upstream && (info.ahead > 0 || info.behind > 0)}>
            {info.upstream && (info.ahead > 0 || info.behind > 0) && (
              <div className="warn-box" style={{ marginTop: 12 }}>
                <AlertTriangle size={14} />
                <span>
                  {info.ahead > 0 && info.behind > 0
                    ? '本地和上游已分叉'
                    : info.behind > 0 ? '上游有新提交' : '本地有未推送的提交'}
                </span>
              </div>
            )}
          </Collapse>
          {lfs?.tracked && (
            <div className="lfs-row">
              <div className="lfs-row__main">
                <span className="lfs-row__title">Git LFS</span>
                <span className="muted small">
                  已跟踪 LFS 文件 {lfs.pointers.length} 个 · 属性规则 {lfs.attributes.length} 条
                </span>
                {!lfs.installed && <span className="badge badge--amber">未安装 git lfs</span>}
              </div>
              <button
                type="button"
                className="btn btn--sm"
                disabled={!lfs.installed || lfsBusy}
                title={!lfs.installed ? '需要先安装 git lfs' : '下载当前检出版本的 LFS 文件'}
                onClick={() => void pullLfs()}
              >
                {lfsBusy ? <Spinner size={13} /> : <Download size={13} />} 拉取 LFS 文件
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <div className="card__title"><Cloud size={15} /> 远程仓库</div>
          <button type="button" className="btn btn--sm btn--primary" onClick={() => setAddOpen(true)}><Plus size={13} /> 添加远端</button>
        </div>
        {loading && !remotes ? (
          <div className="center-load"><Spinner /> 读取远端…</div>
        ) : !remotes || remotes.length === 0 ? (
          <EmptyState icon={<Cloud size={22} />} title="还没有配置远端">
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
            await executePull(input);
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
            await beginPush(input);
          }}
        />
      )}

      {upload && (
        <UploadPreviewModal
          preview={upload}
          busy={busy !== null}
          onClose={() => { if (busy === null) setUpload(null); }}
          onConfirm={() => void executePush(upload.input)}
        />
      )}
    </div>
  );
}

function UploadPreviewModal(props: {
  preview: UploadPreview;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { preview, busy, onClose, onConfirm } = props;
  const shown = preview.commits.slice(0, 12);
  const remain = preview.total - shown.length;
  return (
    <Modal
      title="上传到网上"
      icon={<Upload size={15} />}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <div className="sync-actions">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="btn btn--primary" onClick={onConfirm} disabled={busy}>
            {busy ? <Spinner size={13} /> : <Upload size={13} />} 上传
          </button>
        </div>
      )}
    >
      <div className="form-col">
        <div className="upload-summary">
          {preview.first
            ? <>首次上传分支 <strong className="mono">{preview.branch}</strong> 到 <strong className="mono">{preview.targetLabel}</strong>，将上传 {preview.total}{preview.hasMore ? '+' : ''} 个提交。</>
            : <>将上传 <strong>{preview.total}</strong> 个提交到 <strong className="mono">{preview.targetLabel}</strong>。</>}
          {preview.first && <span className="badge badge--amber upload-first">首次上传</span>}
        </div>
        {(preview.input.forceWithLease || preview.input.tags) && (
          <div className="warn-box">
            <AlertTriangle size={14} />
            <span>
              {[
                preview.input.forceWithLease ? '强制推送（--force-with-lease）' : '',
                preview.input.tags ? '同时推送全部标签（--tags）' : '',
              ].filter(Boolean).join(' · ')}
            </span>
          </div>
        )}
        {shown.length > 0 ? (
          <>
            <ul className="upload-list" aria-label="将上传的提交">
              {shown.map((c) => (
                <li key={c.sha} className="upload-item">
                  <span className="mono upload-item__sha">{c.shortSha}</span>
                  <span className="upload-item__subject" title={c.subject}>{c.subject || '（无提交说明）'}</span>
                  <span className="muted upload-item__meta">{c.author?.name || '未知作者'} · {relTime(c.date)}</span>
                </li>
              ))}
            </ul>
            {remain > 0 && <div className="upload-more">还有 {remain} 个</div>}
            {remain <= 0 && preview.first && preview.hasMore && <div className="upload-more">还有更多较早的提交</div>}
          </>
        ) : (
          <div className="muted small">没有需要列出的新提交{preview.first ? '（首次上传会创建远端分支）' : ''}。</div>
        )}
      </div>
    </Modal>
  );
}

function RemoteEditModal(props: {
  title: string;
  submitLabel: string;
  initialName: string;
  initialUrl: string;
  allowNameEdit?: boolean;
  allowEmptyUrl?: boolean;
  onSubmit: (name: string, url: string) => Promise<void>;
  onClose: () => void;
}) {
  const { title, submitLabel, initialName, initialUrl, allowNameEdit = true, allowEmptyUrl, onSubmit, onClose } = props;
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
      </div>
    </Modal>
  );
}
