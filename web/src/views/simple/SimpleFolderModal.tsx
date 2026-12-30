import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, CheckCircle2, Folder, FolderOpen, Loader2, RefreshCw } from 'lucide-react';
import type { FsListResult, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { SmError } from './SmError';
import { plainError, type PlainError } from './shared';

/** 紧凑的文件夹选择器：点文件夹进入，进到项目后打开。 */
export function SimpleFolderModal({ startPath, onClose, onOpened }: {
  startPath?: string | null;
  onClose: () => void;
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
}) {
  const [fs, setFs] = useState<FsListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const browseSeq = useRef(0);

  const browse = useCallback(async (dir?: string) => {
    const seq = ++browseSeq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.fsList(dir);
      if (seq !== browseSeq.current) return;
      setFs(res);
    } catch (e) {
      if (seq !== browseSeq.current) return;
      setError(plainError(e, '这个文件夹没有读出来，请换一个试试。'));
    } finally {
      if (seq === browseSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse(startPath || undefined);
    return () => { browseSeq.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openPath(path: string) {
    const p = path.trim();
    if (!p || opening) return;
    setOpening(true);
    setError(null);
    try {
      const res = await api.openRepo(p);
      onOpened(res.repo, res.status);
    } catch (e) {
      setError(plainError(e, '这个文件夹没有打开，请再试一次。'));
    } finally {
      setOpening(false);
    }
  }

  return (
    <Modal
      title="打开项目"
      icon={<FolderOpen size={16} />}
      onClose={() => { if (!opening) onClose(); }}
      closeOnOverlay={!opening}
      footer={<button type="button" className="btn" disabled={opening} onClick={onClose}>取消</button>}
    >
      <div className="sm-folder">
        <div className="sm-folder__bar">
          <button
            type="button"
            className="sm-textbtn sm-folder__up"
            disabled={!fs?.parent || loading || opening}
            onClick={() => { if (fs?.parent) void browse(fs.parent); }}
          >
            <ArrowUp size={13} /> 上一级
          </button>
          <span className="sm-folder__path" title={fs?.path || ''}>{fs?.path || '正在读取…'}</span>
          <button
            type="button"
            className="sm-icon-btn"
            aria-label="刷新文件夹"
            title="刷新"
            disabled={loading}
            onClick={() => void browse(fs?.path)}
          >
            <RefreshCw size={14} className={loading ? 'sm-spin' : undefined} />
          </button>
        </div>

        {error && <SmError error={error} onDismiss={() => setError(null)} />}

        {fs?.isRepo && (
          <div className="sm-folder__openrow">
            <span className="sm-folder__isrepo"><CheckCircle2 size={13} /> 这是一个项目</span>
            <button
              type="button"
              className="sm-btn sm-btn--primary sm-btn--sm"
              disabled={opening}
              onClick={() => void openPath(fs.path)}
            >
              {opening ? <Loader2 size={13} className="sm-spin" /> : null}
              {opening ? '正在打开' : '打开这个项目'}
            </button>
          </div>
        )}

        {!fs && loading && (
          <div className="sm-loading">
            <Loader2 size={14} className="sm-spin" /> 正在读取文件夹…
          </div>
        )}

        {fs && (
          <div className="sm-folder__list" role="group" aria-label="文件夹">
            {fs.dirs.length === 0 ? (
              <div className="sm-folder__empty">里面没有别的文件夹。</div>
            ) : fs.dirs.map((d) => (
              <button
                key={d.path}
                type="button"
                className="sm-folder__row"
                disabled={opening}
                onClick={() => { setError(null); void browse(d.path); }}
              >
                <Folder size={14} className="sm-folder__icon" aria-hidden="true" />
                <span className="sm-folder__name">{d.name}</span>
                {d.isRepo && <span className="sm-tag">项目</span>}
              </button>
            ))}
          </div>
        )}

        <div className="sm-folder__manual">
          {!manualOpen ? (
            <button
              type="button"
              className="sm-textbtn"
              onClick={() => { setManualOpen(true); if (fs?.path) setManualPath(fs.path); }}
            >
              直接输入文件夹路径
            </button>
          ) : (
            <div className="sm-folder__manualform">
              <label className="sm-field__label" htmlFor="sm-manual-path">文件夹路径</label>
              <div className="sm-field__row">
                <input
                  id="sm-manual-path"
                  className="sm-input"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  placeholder="例如 D:\my-project"
                  disabled={opening}
                  autoFocus
                  spellCheck={false}
                  onKeyDown={(e) => { if (e.key === 'Enter') void openPath(manualPath); }}
                />
                <button
                  type="button"
                  className="sm-btn sm-btn--secondary"
                  disabled={opening || !manualPath.trim()}
                  onClick={() => void openPath(manualPath)}
                >
                  打开
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
