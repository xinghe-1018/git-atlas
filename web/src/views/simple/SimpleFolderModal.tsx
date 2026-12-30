import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowUp, CheckCircle2, Folder, FolderOpen, RefreshCw } from 'lucide-react';
import type { FsListResult, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { Spinner } from '../../components/ui';
import { plainError, type PlainError } from './shared';

/** 大按钮、大字的文件夹选择器：点文件夹进入，进入项目后点「打开这个文件夹」。 */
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

  const browse = useCallback(async (dir?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.fsList(dir);
      setFs(res);
    } catch (e) {
      setError(plainError(e, '这个文件夹没有读出来，请换一个试试。'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse(startPath || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openPath = async (path: string) => {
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
  };

  return (
    <Modal
      title="打开项目文件夹"
      icon={<FolderOpen size={20} />}
      onClose={() => { if (!opening) onClose(); }}
      size="wide"
      closeOnOverlay={!opening}
      footer={<button type="button" className="btn" disabled={opening} onClick={onClose}>取消</button>}
    >
      <div className="sm-folder">
        <div className="sm-folder__bar">
          <button
            type="button"
            className="sm-folder__up"
            disabled={!fs?.parent || loading || opening}
            onClick={() => { if (fs?.parent) void browse(fs.parent); }}
          >
            <ArrowUp size={20} /> 上一级
          </button>
          <button type="button" className="sm-icon-btn" aria-label="刷新文件夹" title="刷新" disabled={loading} onClick={() => void browse(fs?.path)}>
            <RefreshCw size={18} />
          </button>
        </div>
        <div className="sm-folder__path" title={fs?.path || ''}>{fs?.path || '正在读取…'}</div>

        {error && (
          <div className="sm-error" role="alert">
            <AlertTriangle size={22} />
            <div>
              <div className="sm-error__title">{error.title}</div>
              {error.detail && <details className="sm-details"><summary>技术细节</summary><pre>{error.detail}</pre></details>}
            </div>
          </div>
        )}

        {fs?.isRepo && (
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-folder__open" disabled={opening} onClick={() => void openPath(fs.path)}>
            {opening ? <><Spinner size={22} /> 正在打开…</> : <><CheckCircle2 size={24} /> 打开这个文件夹</>}
          </button>
        )}

        {loading && !fs ? (
          <div className="sm-loading"><Spinner size={22} /> 正在读取文件夹…</div>
        ) : null}

        {fs && (
          <div className="sm-folder__list" role="list" aria-label="文件夹列表">
            {fs.dirs.length === 0 ? (
              <div className="sm-empty-inline">这个文件夹里没有别的文件夹。</div>
            ) : fs.dirs.map((d) => (
              <button key={d.path} type="button" className="sm-folder__row" role="listitem" disabled={opening}
                onClick={() => { setError(null); void browse(d.path); }}>
                <span className="sm-folder__icon"><Folder size={24} /></span>
                <span className="sm-folder__name">{d.name}</span>
                {d.isRepo && <span className="sm-file-tag sm-file-tag--add">项目</span>}
              </button>
            ))}
          </div>
        )}

        <div className="sm-folder__manual">
          {!manualOpen ? (
            <button type="button" className="sm-link" onClick={() => { setManualOpen(true); if (fs?.path) setManualPath(fs.path); }}>
              直接输入文件夹路径
            </button>
          ) : (
            <>
              <label className="sm-label" htmlFor="sm-manual-path">文件夹路径</label>
              <input id="sm-manual-path" className="sm-input" value={manualPath} onChange={(e) => setManualPath(e.target.value)}
                placeholder="例如 D:\\my-project" disabled={opening} autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter') void openPath(manualPath); }} />
              <button type="button" className="sm-btn sm-btn--secondary" disabled={opening || !manualPath.trim()} onClick={() => void openPath(manualPath)}>
                打开这个路径
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
