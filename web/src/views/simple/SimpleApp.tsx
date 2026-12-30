import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowDownToLine, CloudUpload, History, LayoutGrid, RefreshCw, Save } from 'lucide-react';
import type { RepoInfo, WorktreeStatus } from '@shared/types';
import type { ViewKey } from '../../view-types';
import { parentPath } from '../../lib/format';
import { SmLogo } from './SmLogo';
import { SimpleFolderModal } from './SimpleFolderModal';
import { SimpleSaveView } from './SimpleSaveView';
import { SimpleHistoryView } from './SimpleHistoryView';
import { SimpleSyncView } from './SimpleSyncView';
import { SimpleMoreView } from './SimpleMoreView';
import { SimpleConflictsView } from './SimpleConflictsView';
import { operationWord, type SimpleTab, type SimpleViewProps } from './shared';

const NAV: { key: SimpleTab; label: string; icon: typeof Save }[] = [
  { key: 'save', label: '保存修改', icon: Save },
  { key: 'history', label: '历史记录', icon: History },
  { key: 'sync', label: '上传下载', icon: CloudUpload },
  { key: 'more', label: '更多功能', icon: LayoutGrid },
];

export function SimpleApp({ repo, info, status, revision, refresh, onOpenRepo, onEnterPro }: {
  repo: string;
  info: RepoInfo;
  status: WorktreeStatus | null;
  revision: number;
  refresh: () => void;
  onOpenRepo: (repo: RepoInfo, status?: WorktreeStatus | null) => void;
  onEnterPro: (view?: ViewKey) => void;
}) {
  const conflictCount = status?.counts.conflicted ?? 0;
  const behind = info.behind || 0;
  const initialTab = (): SimpleTab => (
    conflictCount > 0 ? 'conflicts'
      : status && !status.clean ? 'save'
        : behind > 0 ? 'sync'
          : 'history'
  );
  const [tab, setTab] = useState<SimpleTab>(initialTab);
  const choseTabRef = useRef(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // 首次拿到状态时按「有冲突→冲突，有修改→保存，其余→历史」落位；
  // 之后从“干净的历史页”发现新改动时自动回到保存页，但保存成功后留在保存页显示成功状态。
  useEffect(() => {
    if (choseTabRef.current || !status) return;
    if (conflictCount > 0) { setTab((t) => (t === 'conflicts' ? t : 'conflicts')); return; }
    if (!status.clean) { if (tab === 'history') setTab('save'); return; }
    // 打开项目时若发现网上有还没下载的保存，直接落到上传下载页，避免用户错过。
    if (behind > 0 && tab === 'history') setTab('sync');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, conflictCount, tab, behind]);

  useEffect(() => {
    if (conflictCount > 0 && tab !== 'conflicts' && tab !== 'more') setTab('conflicts');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflictCount]);

  const goTab = (t: SimpleTab) => {
    choseTabRef.current = true;
    if (t === 'save' && conflictCount > 0) { setTab('conflicts'); return; }
    setTab(t);
  };

  const doRefresh = () => {
    setRefreshing(true);
    refresh();
    window.setTimeout(() => setRefreshing(false), 700);
  };

  const viewProps: SimpleViewProps = {
    repo, info, status, revision, refresh,
    goTab,
    openPro: (view) => onEnterPro(view),
  };

  const activeTab: SimpleTab = (tab === 'save' && conflictCount > 0) ? 'conflicts' : tab;
  const op = info.operation;

  return (
    <div className="sm-app">
      <header className="sm-top">
        <div className="sm-top__inner">
          <div className="sm-top__brand">
            <SmLogo size={36} id="sm-top-logo" />
            <div className="sm-top__names">
              <span className="sm-top__name" title={info.path}>{info.name}</span>
              <span className="sm-top__where">{info.branch || '未命名版本'}</span>
            </div>
          </div>
          <div className="sm-top__actions">
            <button type="button" className="sm-top__refresh" onClick={doRefresh} aria-label="刷新项目" title="刷新">
              <RefreshCw size={20} className={refreshing ? 'sm-spin' : undefined} />
              <span>刷新</span>
            </button>
            <button type="button" className="sm-link" onClick={() => onEnterPro()}>专业模式</button>
          </div>
        </div>
      </header>

      <main className="sm-main" id="sm-main">
        {op && tab !== 'conflicts' && (
          <div className="sm-banner sm-banner--warn" role="status">
            <AlertTriangle size={24} />
            <div className="sm-banner__body">
              <div className="sm-banner__title">还有一次{operationWord(op.type)}没有完成</div>
              {op.detail && <div className="sm-banner__sub">{op.detail}</div>}
            </div>
            <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" onClick={() => goTab('conflicts')}>去处理</button>
          </div>
        )}

        {!status ? (
          <div className="sm-page-loading">
            <SmLogo size={56} id="sm-loading-logo" />
            <p>正在读取项目…</p>
          </div>
        ) : tab === 'save' ? (
          <SimpleSaveView {...viewProps} />
        ) : tab === 'history' ? (
          <SimpleHistoryView {...viewProps} />
        ) : tab === 'sync' ? (
          <SimpleSyncView {...viewProps} />
        ) : tab === 'more' ? (
          <SimpleMoreView {...viewProps} onSwitchRepo={() => setSwitchOpen(true)} />
        ) : (
          <SimpleConflictsView {...viewProps} />
        )}
      </main>

      <nav className="sm-nav" aria-label="主要功能">
        <div className="sm-nav__inner">
          {NAV.map((item) => {
            const Icon = item.icon;
            const isSaveTab = item.key === 'save';
            const active = isSaveTab ? (activeTab === 'save' || activeTab === 'conflicts') : activeTab === item.key;
            const label = isSaveTab && conflictCount > 0 ? '解决冲突' : item.label;
            return (
              <button key={item.key} type="button" className={'sm-nav__item' + (active ? ' is-active' : '')}
                aria-current={active ? 'page' : undefined}
                onClick={() => goTab(item.key)}>
                <span className="sm-nav__icon">
                  {isSaveTab && conflictCount > 0 ? <AlertTriangle size={26} />
                    : item.key === 'sync' && behind > 0 ? <ArrowDownToLine size={26} /> : <Icon size={26} />}
                  {(isSaveTab && conflictCount > 0 || item.key === 'sync' && behind > 0) && <span className="sm-nav__dot" aria-hidden="true" />}
                </span>
                <span className="sm-nav__label">{item.key === 'sync' && behind > 0 ? '下载新内容' : label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {switchOpen && (
        <SimpleFolderModal
          startPath={parentPath(info.path) || info.path}
          onClose={() => setSwitchOpen(false)}
          onOpened={(next, nextStatus) => { setSwitchOpen(false); onOpenRepo(next, nextStatus); }}
        />
      )}
    </div>
  );
}
