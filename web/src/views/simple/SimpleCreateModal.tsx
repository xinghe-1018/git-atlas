import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Download, Folder, FolderPlus, Loader2, RefreshCw } from 'lucide-react';
import type { FsListResult, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { joinPath } from '../../lib/format';
import { SmError } from './SmError';
import { plainError, type PlainError } from './shared';

function nameFromUrl(raw: string): string {
  const s = raw.trim().replace(/[\\/]+$/, '').replace(/\.git$/i, '');
  const part = s.split(/[\\/:]/).filter(Boolean).pop() || '';
  return part
    .replace(/[^\w.\-\u4e00-\u9fff]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

/** 新建项目 / 从网上下载项目：选所在文件夹 + 填名字，抽屉式两步在一个弹窗里。 */
export function SimpleCreateModal({ mode, onClose, onOpened }: {
  mode: 'init' | 'clone';
  onClose: () => void;
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
}) {
  const [tab, setTab] = useState<'init' | 'clone'>(mode);
  const [fs, setFs] = useState<FsListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState<PlainError | null>(null);
  const [url, setUrl] = useState('');
  const [initName, setInitName] = useState('new-project');
  const [cloneName, setCloneName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);

  const browse = useCallback(async (dir?: string) => {
    setLoading(true);
    setBrowseError(null);
    try {
      const res = await api.fsList(dir);
      setFs(res);
    } catch (e) {
      setBrowseError(plainError(e, '这个文件夹没有读出来，请换一个试试。'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse();
  }, [browse]);

  function switchTab(next: 'init' | 'clone') {
    if (busy || next === tab) return;
    setTab(next);
    setError(null);
  }

  const derived = nameFromUrl(url);
  const folderName = tab === 'init'
    ? (initName.trim() || 'new-project')
    : (cloneName.trim() || derived || 'project');
  const target = fs ? joinPath(fs.path, folderName) : '';
  const canSubmit = !!fs && !busy && !loading && (tab === 'init' || !!url.trim());

  async function submit() {
    if (!fs || busy) return;
    const name = folderName;
    if (name === '.' || name === '..' || /[\\/]/.test(name)) {
      setError({ title: '项目文件夹名不能带斜杠。' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const dest = joinPath(fs.path, name);
      if (tab === 'init') {
        const res = await api.initRepo(dest);
        onOpened(res.repo, res.status);
      } else {
        const value = url.trim();
        if (!value) {
          setError({ title: '请先填写网上项目的地址。' });
          setBusy(false);
          return;
        }
        const res = await api.cloneRepo(value, dest);
        onOpened(res.repo, res.status);
      }
    } catch (e) {
      setError(plainError(e, tab === 'init' ? '没有新建成功，请再试一次。' : '没有下载成功，请检查地址后再试。'));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={tab === 'init' ? '新建项目' : '从网上下载项目'}
      icon={tab === 'init' ? <FolderPlus size={16} /> : <Download size={16} />}
      onClose={() => { if (!busy) onClose(); }}
      closeOnOverlay={!busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={!canSubmit}>
            {busy && <Loader2 size={13} className="sm-spin" />}
            {busy ? (tab === 'init' ? '正在新建…' : '正在下载…') : (tab === 'init' ? '新建项目' : '下载项目')}
          </button>
        </>
      }
    >
      <div className="sm-create">
        <div className="sm-seg" role="tablist" aria-label="新建或下载">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'init'}
            className={`sm-seg__btn${tab === 'init' ? ' is-active' : ''}`}
            onClick={() => switchTab('init')}
          >
            新建项目
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clone'}
            className={`sm-seg__btn${tab === 'clone' ? ' is-active' : ''}`}
            onClick={() => switchTab('clone')}
          >
            从网上下载
          </button>
        </div>

        <div className="sm-field">
          <span className="sm-field__label">{tab === 'init' ? '新建到' : '下载到'}</span>
          <div className="sm-folder__bar">
            <button
              type="button"
              className="sm-textbtn sm-folder__up"
              disabled={!fs?.parent || loading || busy}
              onClick={() => { if (fs?.parent) { setError(null); void browse(fs.parent); } }}
            >
              <ArrowUp size={13} /> 上一级
            </button>
            <span className="sm-folder__path" title={fs?.path || ''}>{fs?.path || '正在读取…'}</span>
            <button
              type="button"
              className="sm-icon-btn"
              aria-label="刷新文件夹"
              title="刷新"
              disabled={loading || busy}
              onClick={() => void browse(fs?.path)}
            >
              <RefreshCw size={14} className={loading ? 'sm-spin' : undefined} />
            </button>
          </div>
          {browseError && <SmError error={browseError} onDismiss={() => setBrowseError(null)} />}
          {fs && (
            <div className="sm-folder__list sm-folder__list--create" role="group" aria-label="文件夹">
              {fs.dirs.length === 0 ? (
                <div className="sm-folder__empty">里面没有文件夹，可以直接在这里新建。</div>
              ) : fs.dirs.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  className="sm-folder__row"
                  disabled={busy}
                  onClick={() => { setError(null); void browse(d.path); }}
                >
                  <Folder size={14} className="sm-folder__icon" aria-hidden="true" />
                  <span className="sm-folder__name">{d.name}</span>
                  {d.isRepo && <span className="sm-tag">项目</span>}
                </button>
              ))}
            </div>
          )}
          {!fs && loading && (
            <div className="sm-loading">
              <Loader2 size={14} className="sm-spin" /> 正在读取文件夹…
            </div>
          )}
        </div>

        {tab === 'clone' && (
          <label className="sm-field">
            <span className="sm-field__label">网上项目地址</span>
            <input
              id="sm-clone-url"
              className="sm-input"
              type="text"
              value={url}
              onChange={(e) => { setUrl(e.target.value); setError(null); }}
              placeholder="https://… 或 git@…"
              spellCheck={false}
              autoFocus
              disabled={busy}
            />
          </label>
        )}

        <label className="sm-field">
          <span className="sm-field__label">项目文件夹名</span>
          <input
            id="sm-project-name"
            className="sm-input"
            type="text"
            value={tab === 'init' ? initName : cloneName}
            onChange={(e) => {
              if (tab === 'init') setInitName(e.target.value);
              else setCloneName(e.target.value);
              setError(null);
            }}
            placeholder={tab === 'init' ? 'new-project' : (derived || 'project')}
            spellCheck={false}
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </label>

        {target && (
          <div className="sm-create__target" title={target}>
            <Folder size={13} /> <span>{target}</span>
          </div>
        )}

        {error && <SmError error={error} onDismiss={() => setError(null)} />}
      </div>
    </Modal>
  );
}
