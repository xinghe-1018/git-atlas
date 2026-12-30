import { useEffect, useState } from 'react';
import {
  FolderOpen, FolderPlus, Download, Clock, X, RefreshCw, AlertTriangle, GitBranch, GitMerge,
  GitCommitHorizontal, Layers, Map, History, Sparkles, ArrowRight,
} from 'lucide-react';
import type { RecentRepo, RepoInfo, WorktreeStatus } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import { useToast } from '../components/Toast';
import { RepoModal, type RepoModalMode } from '../components/RepoModal';
import { Spinner, EmptyState } from '../components/ui';
import { relTime } from '../lib/format';

export default function Welcome({ onOpened }: { onOpened: (repo: RepoInfo, status?: WorktreeStatus | null) => void }) {
  const toast = useToast();
  const [recent, setRecent] = useState<RecentRepo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<RepoModalMode | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listRepos();
      setRecent(res.recent);
    } catch (e) {
      toast.error('读取最近仓库失败', errorDetail(e) || errorText(e));
      setRecent([]);
    } finally { setLoading(false); }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const openRecent = async (r: RecentRepo) => {
    if (opening) return;
    setOpening(r.path);
    try {
      const res = await api.openRepo(r.path);
      onOpened(res.repo, res.status);
    } catch (e) {
      toast.error('打开仓库失败', errorDetail(e) || errorText(e));
      void load();
    } finally { setOpening(null); }
  };

  const removeRecent = async (r: RecentRepo) => {
    try {
      await api.removeRecent(r.path);
      setRecent((prev) => (prev || []).filter((x) => x.path !== r.path));
    } catch (e) {
      toast.error('移除记录失败', errorDetail(e) || errorText(e));
    }
  };

  const list = recent ?? [];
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
        <div className="welcome__sub">
          把 Git 的日常流程变成看得见、点得动的图形界面：可视化提交图与分支、逐块暂存与提交、合并 / 变基 / 挑选 / 还原、
          三方冲突解决、储藏、标签、远程同步，以及交互式变基、工作树、子模块、二分调试、reflog 与操作日志。
        </div>
      </div>

      <div className="welcome__actions">
        <button type="button" className="welcome-card" onClick={() => setModal('open')}>
          <span className="welcome-card__icon"><FolderOpen size={18} /></span>
          <span className="welcome-card__title">打开仓库</span>
          <span className="welcome-card__desc">打开本机已有的 Git 仓库，浏览提交历史、分支与工作区状态。</span>
        </button>
        <button type="button" className="welcome-card welcome-card--blue" onClick={() => setModal('init')}>
          <span className="welcome-card__icon"><FolderPlus size={18} /></span>
          <span className="welcome-card__title">新建仓库</span>
          <span className="welcome-card__desc">选择一个目录执行 git init，从零开始一个新的 Git 仓库并完成首次提交。</span>
        </button>
        <button type="button" className="welcome-card welcome-card--purple" onClick={() => setModal('clone')}>
          <span className="welcome-card__icon"><Download size={18} /></span>
          <span className="welcome-card__title">克隆仓库</span>
          <span className="welcome-card__desc">从远程 URL 或本地路径执行 git clone，把仓库克隆到本机。</span>
        </button>
      </div>

      <div className="card">
        <div className="card__head">
          <div className="card__title"><Clock size={15} /> 最近打开的仓库 {list.length > 0 && <span className="badge badge--muted">{list.length}</span>}</div>
          <button type="button" className="icon-btn icon-btn--sm" title="刷新最近仓库" disabled={loading} onClick={() => void load()}><RefreshCw size={13} /></button>
        </div>
        <div style={{ padding: '4px 14px 14px' }}>
          {loading && recent === null ? (
            <div className="center-load"><Spinner /> 读取最近仓库…</div>
          ) : list.length === 0 ? (
            <EmptyState icon={<FolderOpen size={22} />} title="还没有打开过仓库" desc="从上方选择「打开仓库」「新建仓库」或「克隆仓库」开始；成功打开后，这里会保留最近使用记录，方便一键回来。" />
          ) : (
            <div className="recent-list">
              {list.map((r) => (
                <div key={r.path} className="recent-item recent-item--row" role="button" tabIndex={0}
                  onClick={() => void openRecent(r)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void openRecent(r); }}>
                  <span className="recent-item__icon"><span className="icon-swap" key={opening === r.path ? 'loading' : 'idle'}>{opening === r.path ? <Spinner size={15} /> : <GitBranch size={15} />}</span></span>
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span className="recent-item__name">{r.name} {r.exists === false && <span className="recent-item__missing badge badge--red">目录不存在</span>}</span>
                    <span className="recent-item__path">{r.path}</span>
                  </span>
                  <span className="muted small" style={{ flex: 'none' }}>{r.lastOpened ? relTime(new Date(r.lastOpened).toISOString()) : ''}</span>
                  <button type="button" className="icon-btn icon-btn--sm" title="从最近列表移除" aria-label={'移除 ' + r.name}
                    onClick={(e) => { e.stopPropagation(); void removeRecent(r); }}><X size={13} /></button>
                  <ArrowRight size={14} style={{ color: 'var(--faint)', flex: 'none' }} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="welcome-feature-grid">
        <div className="welcome-feature">
          <GitCommitHorizontal size={16} />
          <div><strong>可视化历史</strong><span>彩色提交图、分支/标签引用、合并与分叉一眼看清；支持搜索、按作者/路径筛选与逐文件 diff、blame。</span></div>
        </div>
        <div className="welcome-feature">
          <Layers size={16} />
          <div><strong>细粒度暂存</strong><span>逐文件、逐 hunk 暂存 / 取消暂存，丢弃修改前先预览；提交支持 amend、signoff、--allow-empty。</span></div>
        </div>
        <div className="welcome-feature">
          <GitMerge size={16} />
          <div><strong>完整分支工作流</strong><span>创建 / 检出 / 合并 / 变基 / 重命名 / 删除分支；三方冲突对照合并、编辑结果、继续或中止操作。</span></div>
        </div>
        <div className="welcome-feature">
          <History size={16} />
          <div><strong>远程与高级工具</strong><span>fetch / pull / push、标签与储藏管理；交互式变基、工作树、子模块、bisect 二分调试、clean、reflog 与命令日志。</span></div>
        </div>
      </div>

      <div className="welcome-foot">
        <Sparkles size={13} /> 所有操作都在本机执行真实的 Git 命令，并写入「操作日志」可追溯；丢弃更改、删除分支 / 标签等不可逆操作会先弹窗确认，暂存、提交等可恢复的写操作直接执行。界面内不执行任意 shell 命令。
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
