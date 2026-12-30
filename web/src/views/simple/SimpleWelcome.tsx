import { useEffect, useState } from 'react';
import { ArrowRight, Download, FolderOpen, FolderPlus, Loader2 } from 'lucide-react';
import type { RecentRepo, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { parentPath, relTime } from '../../lib/format';
import { SmLogo } from './SmLogo';
import { SmError } from './SmError';
import { SimpleFolderModal } from './SimpleFolderModal';
import { SimpleCreateModal } from './SimpleCreateModal';
import { plainError, type PlainError } from './shared';

export function SimpleWelcome({ onOpened, onEnterPro }: {
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  onEnterPro: () => void;
}) {
  const [recent, setRecent] = useState<RecentRepo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [folderOpen, setFolderOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'init' | 'clone' | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<PlainError | null>(null);

  async function load() {
    try {
      const res = await api.listRepos();
      setRecent(res.recent);
    } catch {
      setRecent([]);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); }, []);

  async function openRecent(r: RecentRepo) {
    if (opening) return;
    setOpening(r.path);
    setError(null);
    try {
      const res = await api.openRepo(r.path);
      onOpened(res.repo, res.status);
    } catch (e) {
      setError(plainError(e, '这个项目没有打开，请重新选择项目文件夹。'));
      void load();
    } finally {
      setOpening(null);
    }
  }

  const list = recent ?? [];
  const latest = list.find((r) => r.exists !== false);
  const startPath = latest ? parentPath(latest.path) : null;

  return (
    <div className="sm-welcome">
      <header className="sm-welcome__top">
        <div className="sm-welcome__brand">
          <SmLogo size={22} id="sm-welcome-logo" />
          <span>GitAtlas</span>
        </div>
        <button type="button" className="sm-textbtn sm-welcome__pro" onClick={onEnterPro}>专业模式</button>
      </header>

      <main className="sm-welcome__inner">
        <h1 className="sm-welcome__title">打开项目</h1>

        <div className="sm-welcome__actions">
          <button
            type="button"
            className="sm-btn sm-btn--primary"
            onClick={() => { setError(null); setFolderOpen(true); }}
          >
            <FolderOpen size={15} /> 选择文件夹
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => { setError(null); setCreateMode('init'); }}>
            <FolderPlus size={15} /> 新建项目
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => { setError(null); setCreateMode('clone'); }}>
            <Download size={15} /> 从网上下载
          </button>
        </div>

        {error && <SmError error={error} onDismiss={() => setError(null)} />}

        <section className="sm-welcome__recent" aria-label="最近打开过">
          <h2 className="sm-welcome__recent-title">最近打开过</h2>
          {loading ? (
            <div className="sm-loading">
              <Loader2 size={14} className="sm-spin" /> 正在读取…
            </div>
          ) : list.length === 0 ? (
            <div className="sm-empty">还没有打开过项目。</div>
          ) : (
            <div className="sm-recent" role="list">
              {list.slice(0, 6).map((r) => {
                const gone = r.exists === false;
                return (
                  <button
                    key={r.path}
                    type="button"
                    className="sm-recent__row"
                    role="listitem"
                    disabled={!!opening}
                    onClick={() => void openRecent(r)}
                    title={r.path}
                  >
                    <FolderOpen size={15} className="sm-recent__icon" aria-hidden="true" />
                    <span className="sm-recent__body">
                      <span className="sm-recent__name">{r.name}</span>
                      <span className="sm-recent__path">{r.path}</span>
                    </span>
                    <span className="sm-recent__time">{gone ? '文件夹找不到了' : relTime(new Date(r.lastOpened).toISOString())}</span>
                    {opening === r.path
                      ? <Loader2 size={14} className="sm-spin sm-recent__arrow" aria-hidden="true" />
                      : <ArrowRight size={14} className="sm-recent__arrow" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </main>

      {folderOpen && (
        <SimpleFolderModal
          startPath={startPath}
          onClose={() => setFolderOpen(false)}
          onOpened={(repo, status) => { setFolderOpen(false); onOpened(repo, status); }}
        />
      )}
      {createMode && (
        <SimpleCreateModal
          mode={createMode}
          onClose={() => setCreateMode(null)}
          onOpened={(repo, status) => { setCreateMode(null); onOpened(repo, status); }}
        />
      )}
    </div>
  );
}
