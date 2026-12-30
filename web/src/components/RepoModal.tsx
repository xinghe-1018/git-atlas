import { useEffect, useState } from 'react';
import {
  FolderOpen, FolderPlus, Download, Folder, ArrowUp, GitBranch, AlertTriangle, X, RefreshCw,
} from 'lucide-react';
import type { RepoInfo, FsListResult, WorktreeStatus } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import { Modal } from './Modal';
import { Spinner } from './ui';

export type RepoModalMode = 'open' | 'init' | 'clone';

export function RepoModal({ mode: initialMode, onClose, onDone }: {
  mode: RepoModalMode;
  onClose: () => void;
  onDone: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
}) {
  const [mode, setMode] = useState<RepoModalMode>(initialMode);
  const [fs, setFs] = useState<FsListResult | null>(null);
  const [fsLoading, setFsLoading] = useState(false);
  const [dirInput, setDirInput] = useState('');
  const [initBranch, setInitBranch] = useState('');
  const [cloneUrl, setCloneUrl] = useState('');
  const [clonePath, setClonePath] = useState('');
  const [cloneBranch, setCloneBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = async (dir?: string) => {
    setFsLoading(true);
    try {
      const res = await api.fsList(dir);
      setFs(res);
      if (mode !== 'clone') setDirInput(res.path);
    } catch (e) {
      setError(errorDetail(e) || errorText(e));
    } finally { setFsLoading(false); }
  };

  useEffect(() => { void browse(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const switchMode = (m: RepoModalMode) => {
    if (busy) return;
    setMode(m); setError(null);
    if (m !== 'clone' && fs === null) void browse();
  };

  const submit = async () => {
    if (busy) return;
    setError(null);
    try {
      if (mode === 'open') {
        const p = dirInput.trim();
        if (!p) { setError('请输入或选择一个仓库目录。'); return; }
        setBusy(true);
        const res = await api.openRepo(p);
        onDone(res.repo, res.status);
      } else if (mode === 'init') {
        const p = dirInput.trim();
        if (!p) { setError('请输入要初始化的目录路径（不存在时会自动创建）。'); return; }
        setBusy(true);
        const res = await api.initRepo(p, initBranch.trim() || undefined);
        onDone(res.repo, res.status);
      } else {
        const u = cloneUrl.trim(); const p = clonePath.trim();
        if (!u) { setError('请输入要克隆的仓库 URL。'); return; }
        if (!p) { setError('请输入克隆到的本地目录路径。'); return; }
        setBusy(true);
        const res = await api.cloneRepo(u, p, cloneBranch.trim() || undefined);
        onDone(res.repo, res.status);
      }
    } catch (e) {
      setError(errorDetail(e) || errorText(e));
    } finally { setBusy(false); }
  };

  const title = mode === 'open' ? '打开仓库' : mode === 'init' ? '新建仓库' : '克隆仓库';
  const icon = mode === 'open' ? <FolderOpen size={17} /> : mode === 'init' ? <FolderPlus size={17} /> : <Download size={17} />;
  const submitLabel = mode === 'open' ? '打开仓库' : mode === 'init' ? '初始化仓库' : '克隆仓库';

  return (
    <Modal
      title={title}
      icon={icon}
      onClose={() => { if (!busy) onClose(); }}
      size="wide"
      closeOnOverlay={!busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void submit()}>
            {busy ? <Spinner size={14} /> : icon} {busy ? (mode === 'clone' ? '正在克隆…' : mode === 'init' ? '正在初始化…' : '正在打开…') : submitLabel}
          </button>
        </>
      }
    >
      <div className="pill-tabs" role="tablist" aria-label="仓库操作" style={{ marginBottom: 14 }}>
        <button type="button" role="tab" aria-selected={mode === 'open'} className={'pill-tab' + (mode === 'open' ? ' is-active' : '')} disabled={busy} onClick={() => switchMode('open')}><FolderOpen size={13} /> 打开已有仓库</button>
        <button type="button" role="tab" aria-selected={mode === 'init'} className={'pill-tab' + (mode === 'init' ? ' is-active' : '')} disabled={busy} onClick={() => switchMode('init')}><FolderPlus size={13} /> 新建（git init）</button>
        <button type="button" role="tab" aria-selected={mode === 'clone'} className={'pill-tab' + (mode === 'clone' ? ' is-active' : '')} disabled={busy} onClick={() => switchMode('clone')}><Download size={13} /> 克隆（git clone）</button>
      </div>

      {mode === 'open' && (
        <div className="view-stack" style={{ gap: 12 }}>
          <div className="field">
            <label htmlFor="repo-path">仓库路径（输入绝对路径，或在下方目录树中逐级进入）</label>
            <div className="row" style={{ gap: 6 }}>
              <input id="repo-path" className="input input--sm mono" style={{ flex: 1 }} value={dirInput} onChange={(e) => setDirInput(e.target.value)} placeholder="例如 D:\\my-repo"
                onKeyDown={(e) => { if (e.key === 'Enter') void browse(dirInput.trim() || undefined); }} onFocus={(e) => e.currentTarget.select()} disabled={busy} autoFocus />
              <button type="button" className="btn btn--sm" disabled={fsLoading || busy} onClick={() => void browse(dirInput.trim() || undefined)}><RefreshCw size={13} /> 浏览</button>
            </div>
          </div>
          <FsBrowser fs={fs} loading={fsLoading} onEnter={(p) => void browse(p)} onUp={() => { if (fs?.parent) void browse(fs.parent); }} onPick={(p) => setDirInput(p)} />
          <div className="tool-note">进入包含 .git 的目录后点击「打开仓库」；也可以直接在上方输入路径。带 <GitBranch size={11} /> 标记的目录本身是一个 Git 仓库。</div>
        </div>
      )}

      {mode === 'init' && (
        <div className="view-stack" style={{ gap: 12 }}>
          <div className="field">
            <label htmlFor="init-path">要初始化的目录（不存在时会创建；已存在但不是仓库也可以）</label>
            <div className="row" style={{ gap: 6 }}>
              <input id="init-path" className="input input--sm mono" style={{ flex: 1 }} value={dirInput} onChange={(e) => setDirInput(e.target.value)} placeholder="例如 D:\\new-project"
                onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} disabled={busy} autoFocus />
              <button type="button" className="btn btn--sm" disabled={fsLoading || busy} onClick={() => void browse(dirInput.trim() || undefined)}><RefreshCw size={13} /> 浏览</button>
            </div>
          </div>
          <div className="field" style={{ maxWidth: 320 }}>
            <label htmlFor="init-branch">初始分支名（可选）</label>
            <input id="init-branch" className="input input--sm mono" value={initBranch} onChange={(e) => setInitBranch(e.target.value)} placeholder="留空则使用 Git 默认（如 main / master）" disabled={busy} />
          </div>
          <FsBrowser fs={fs} loading={fsLoading} onEnter={(p) => void browse(p)} onUp={() => { if (fs?.parent) void browse(fs.parent); }} onPick={(p) => setDirInput(p)} />
          <div className="tool-note">将执行 git init：在目标目录创建 .git 仓库。不会自动提交或添加远程；初始化后可在「工作台」进行首次提交。</div>
        </div>
      )}

      {mode === 'clone' && (
        <div className="view-stack" style={{ gap: 12 }}>
          <div className="field">
            <label htmlFor="clone-url">仓库 URL</label>
            <input id="clone-url" className="input input--sm mono" value={cloneUrl} onChange={(e) => setCloneUrl(e.target.value)} placeholder="https://github.com/user/repo.git / git@… / 本地路径或 file://" disabled={busy} autoFocus />
          </div>
          <div className="field">
            <label htmlFor="clone-path">克隆到的本地目录（应不存在或为空目录）</label>
            <input id="clone-path" className="input input--sm mono" value={clonePath} onChange={(e) => setClonePath(e.target.value)} placeholder="例如 D:\\my-repo" disabled={busy} />
          </div>
          <div className="field" style={{ maxWidth: 320 }}>
            <label htmlFor="clone-branch">指定分支（可选）</label>
            <input id="clone-branch" className="input input--sm mono" value={cloneBranch} onChange={(e) => setCloneBranch(e.target.value)} placeholder="留空则使用远程默认分支" disabled={busy} />
          </div>
          <div className="info-box">
            <AlertTriangle size={14} />
            <div>git clone 可能需要网络与认证。使用 HTTPS 时可能需要本机已配置凭据管理器或访问令牌；使用 SSH 时需要已配置密钥。克隆大仓库可能需要一些时间，请耐心等待弹窗完成。</div>
          </div>
        </div>
      )}

      {error && (
        <div className="warn-box warn-box--red" role="alert" style={{ marginTop: 12 }}>
          <AlertTriangle size={14} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>操作失败</strong>
            <div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{error}</div>
          </div>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => setError(null)} aria-label="关闭错误提示"><X size={13} /></button>
        </div>
      )}
    </Modal>
  );
}

function FsBrowser({ fs, loading, onEnter, onUp, onPick }: {
  fs: FsListResult | null;
  loading: boolean;
  onEnter: (path: string) => void;
  onUp: () => void;
  onPick: (path: string) => void;
}) {
  return (
    <div className="fs-browser">
      <div className="fs-browser__head">
        <button type="button" className="icon-btn icon-btn--sm" title="上一级目录" disabled={!fs?.parent || loading} onClick={onUp}><ArrowUp size={13} /></button>
        <span className="fs-browser__path" title={fs?.path}>{fs?.path || '…'}</span>
        {fs?.isRepo && <span className="badge badge--green"><GitBranch size={10} /> 这是一个 Git 仓库</span>}
        {loading && <Spinner size={12} />}
      </div>
      <div className="fs-browser__list">
        {!fs && loading && <div className="center-load" style={{ padding: 18 }}><Spinner /> 读取目录…</div>}
        {fs && fs.dirs.length === 0 && <div className="muted small" style={{ padding: '10px 8px' }}>这个目录下没有子目录。</div>}
        {fs && fs.dirs.map((d) => (
          <button key={d.path} type="button" className="fs-row" onClick={() => onEnter(d.path)} onDoubleClick={() => onPick(d.path)} title={d.path + '（单击进入，双击只填入路径）'}>
            <Folder size={14} />
            <span className="fs-row__name">{d.name}</span>
            {d.isRepo && <span className="badge badge--green"><GitBranch size={10} /> 仓库</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
