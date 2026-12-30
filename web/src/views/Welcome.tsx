import { useState } from 'react';
import { FolderOpen, FolderPlus, Download } from 'lucide-react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import { RepoModal, type RepoModalMode } from '../components/RepoModal';
import { RepoCatalogPanel } from '../components/RepoCatalogPanel';

export default function Welcome({ onOpened }: { onOpened: (repo: RepoInfo, status?: WorktreeStatus | null, opts?: { insights?: boolean }) => void }) {
  const [modal, setModal] = useState<RepoModalMode | null>(null);

  return (
    <div className="welcome">
      <div className="welcome__hero">
        <div className="welcome__logo" aria-hidden="true">
          <svg width="34" height="34" viewBox="0 0 32 32" fill="none">
            <path d="M9 7v18M23 7v7a5 5 0 0 1-5 5h-4a5 5 0 0 0-5 5" stroke="var(--on-accent)" strokeWidth="2.4" strokeLinecap="round" />
            <circle cx="9" cy="7" r="3.4" fill="var(--on-accent)" />
            <circle cx="23" cy="7" r="3.4" fill="var(--on-accent)" />
            <circle cx="9" cy="25" r="3.4" fill="var(--on-accent)" />
            <circle cx="23" cy="19" r="3.4" fill="var(--on-accent)" />
          </svg>
        </div>
        <div className="welcome__title">GitAtlas</div>
      </div>

      <div className="welcome__actions">
        <button type="button" className="welcome-card" onClick={() => setModal('open')}>
          <span className="welcome-card__icon"><FolderOpen size={18} /></span>
          <span className="welcome-card__title">打开仓库</span>
        </button>
        <button type="button" className="welcome-card welcome-card--blue" onClick={() => setModal('init')}>
          <span className="welcome-card__icon"><FolderPlus size={18} /></span>
          <span className="welcome-card__title">新建仓库</span>
        </button>
        <button type="button" className="welcome-card welcome-card--purple" onClick={() => setModal('clone')}>
          <span className="welcome-card__icon"><Download size={18} /></span>
          <span className="welcome-card__title">克隆仓库</span>
        </button>
      </div>

      <div className="card cat-pro">
        <RepoCatalogPanel onOpened={onOpened} />
      </div>

      {modal && (
        <RepoModal
          mode={modal}
          onClose={() => setModal(null)}
          onDone={(repo, status) => { setModal(null); onOpened(repo, status); }}
        />
      )}
    </div>
  );
}
