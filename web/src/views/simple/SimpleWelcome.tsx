import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, Clock, Download, FolderOpen, FolderPlus } from 'lucide-react';
import type { RecentRepo, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { RepoModal, type RepoModalMode } from '../../components/RepoModal';
import { Spinner } from '../../components/ui';
import { parentPath, relTime } from '../../lib/format';
import { SmLogo } from './SmLogo';
import { SimpleFolderModal } from './SimpleFolderModal';
import { plainError, type PlainError } from './shared';

export function SimpleWelcome({ onOpened, onEnterPro }: {
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  onEnterPro: () => void;
}) {
  const [recent, setRecent] = useState<RecentRepo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [folderOpen, setFolderOpen] = useState(false);
  const [repoModal, setRepoModal] = useState<RepoModalMode | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<PlainError | null>(null);

  const load = async () => {
    try {
      const res = await api.listRepos();
      setRecent(res.recent);
    } catch {
      setRecent([]);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  const openRecent = async (r: RecentRepo) => {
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
  };

  const list = recent ?? [];
  const latest = list.find((r) => r.exists !== false);
  const startPath = latest ? parentPath(latest.path) : null;

  return (
    <div className="sm-welcome">
      <header className="sm-welcome__top">
        <div className="sm-welcome__brand">
          <SmLogo size={44} id="sm-welcome-logo" />
          <span>GitAtlas</span>
        </div>
        <button type="button" className="sm-link sm-welcome__pro" onClick={onEnterPro}>专业模式</button>
      </header>

      <main className="sm-welcome__inner">
        <h1 className="sm-welcome__title">打开一个项目</h1>

        <button type="button" className="sm-btn sm-btn--primary sm-btn--hero sm-welcome__primary"
          onClick={() => { setError(null); setFolderOpen(true); }}>
          <FolderOpen size={30} /> 打开项目文件夹
        </button>

        <div className="sm-welcome__actions">
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => { setError(null); setRepoModal('init'); }}>
            <FolderPlus size={22} /> 新建项目
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => { setError(null); setRepoModal('clone'); }}>
            <Download size={22} /> 从网上下载项目
          </button>
        </div>

        {error && (
          <div className="sm-error" role="alert">
            <AlertTriangle size={22} />
            <div>
              <div className="sm-error__title">{error.title}</div>
              {error.detail && <details className="sm-details"><summary>技术细节</summary><pre>{error.detail}</pre></details>}
            </div>
          </div>
        )}

        <section className="sm-welcome__recent" aria-label="最近打开过">
          <h2 className="sm-welcome__recent-title">最近打开过</h2>
          {loading ? (
            <div className="sm-loading"><Spinner size={20} /> 正在读取…</div>
          ) : list.length === 0 ? (
            <div className="sm-empty-inline">还没有打开过项目。</div>
          ) : (
            <div className="sm-recent-list">
              {list.slice(0, 6).map((r) => {
                const gone = r.exists === false;
                return (
                  <button key={r.path} type="button" className="sm-recent-row" disabled={!!opening}
                    onClick={() => void openRecent(r)} title={r.path}>
                    <span className="sm-recent-row__icon"><FolderOpen size={26} /></span>
                    <span className="sm-recent-row__body">
                      <span className="sm-recent-row__name">{r.name}</span>
                      <span className="sm-recent-row__path">{r.path}</span>
                      <span className="sm-recent-row__time">
                        <Clock size={14} /> {gone ? '文件夹找不到了' : relTime(new Date(r.lastOpened).toISOString())}
                      </span>
                    </span>
                    <span className="sm-recent-row__arrow">
                      {opening === r.path ? <Spinner size={20} /> : <ArrowRight size={24} />}
                    </span>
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
      {repoModal && (
        <RepoModal
          mode={repoModal}
          onClose={() => setRepoModal(null)}
          onDone={(repo, status) => { setRepoModal(null); onOpened(repo, status); }}
        />
      )}
    </div>
  );
}
