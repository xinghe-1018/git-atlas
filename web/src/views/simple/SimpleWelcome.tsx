import { useState } from 'react';
import { Download, FolderOpen, FolderPlus, Github } from 'lucide-react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import { parentPath } from '../../lib/format';
import { RepoCatalogPanel } from '../../components/RepoCatalogPanel';
import { repoCatalogStore } from '../../lib/repoCatalog';
import { SmLogo } from './SmLogo';
import { SimpleFolderModal } from './SimpleFolderModal';
import { SimpleCreateModal } from './SimpleCreateModal';
import { GithubImportModal } from './GithubImportModal';

export function SimpleWelcome({ onOpened, onEnterPro }: {
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null, opts?: { insights?: boolean }) => void;
  onEnterPro: () => void;
}) {
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderStart, setFolderStart] = useState<string | null>(null);
  const [createMode, setCreateMode] = useState<'init' | 'clone' | null>(null);
  const [githubOpen, setGithubOpen] = useState(false);

  function chooseFolder() {
    const entries = repoCatalogStore.getSnapshot().entries;
    const latest = entries.find((entry) => entry.openable && entry.lastOpened != null)
      ?? entries.find((entry) => entry.openable);
    setFolderStart(latest ? parentPath(latest.path) : null);
    setFolderOpen(true);
  }

  return (
    <div className="sm-welcome">
      <header className="sm-welcome__top">
        <div className="sm-welcome__brand">
          <SmLogo size={22} id="sm-welcome-logo" />
          <span>GitAtlas</span>
        </div>
        <button type="button" className="sm-textbtn sm-welcome__pro" onClick={onEnterPro}>专业模式</button>
      </header>

      <main className="sm-welcome__inner" id="main-content" tabIndex={-1}>
        <h1 className="sm-welcome__title">打开项目</h1>

        <div className="sm-welcome__actions">
          <button
            type="button"
            className="sm-btn sm-btn--primary"
            onClick={chooseFolder}
          >
            <FolderOpen size={15} /> 选择文件夹
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => setCreateMode('init')}>
            <FolderPlus size={15} /> 新建项目
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => setCreateMode('clone')}>
            <Download size={15} /> 从网上下载
          </button>
          <button type="button" className="sm-btn sm-btn--secondary" onClick={() => setGithubOpen(true)}>
            <Github size={15} /> 从 GitHub 导入
          </button>
        </div>

        <RepoCatalogPanel onOpened={onOpened} hideGithubImport />
      </main>

      {folderOpen && (
        <SimpleFolderModal
          startPath={folderStart}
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
      {githubOpen && (
        <GithubImportModal
          onClose={() => setGithubOpen(false)}
          onOpened={(repo, status, opts) => { setGithubOpen(false); onOpened(repo, status, opts); }}
        />
      )}
    </div>
  );
}
