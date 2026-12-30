import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  AlertTriangle,
  FolderGit2,
  FolderOpen,
  Github,
  Loader2,
  RefreshCw,
  Search,
  Star,
  X,
} from 'lucide-react';
import type { CatalogEntry, RepoInfo, WorktreeStatus } from '@shared/types';
import { fmtDate, parentPath, relTime } from '../lib/format';
import {
  RepoQuery,
  entriesWithLiveScan,
  repoCatalogStore,
  useRepoCatalog,
  type CatalogFilter,
  type RepoCatalogStore,
} from '../lib/repoCatalog';
import { SmError } from '../views/simple/SmError';
import { plainError, type PlainError } from '../views/simple/shared';
import { GithubImportModal } from '../views/simple/GithubImportModal';
import '../catalog.css';

let autoScanClaimed = false;

/**
 * 每次页面加载最多自动扫描一次（StrictMode 重挂载由模块标记防重入）。
 * 不用 sessionStorage 记住：刷新页面可能发生在扫描途中，新页面需要重新接入/发起扫描，
 * 否则会停留在刷新前那份没有 discovered 条目的旧快照上。
 */
function claimAutoScan(): boolean {
  if (autoScanClaimed) return false;
  autoScanClaimed = true;
  return true;
}

const FILTERS: { key: CatalogFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'pinned', label: '固定' },
  { key: 'recent', label: '最近' },
  { key: 'discovered', label: '本机' },
];

function statusLabel(entry: CatalogEntry): string | null {
  if (!entry.exists || entry.kind === 'missing') return '找不到';
  if (entry.bare || entry.kind === 'bare') return '裸仓库';
  if (!entry.openable) return '暂不支持';
  return null;
}

function entryTime(entry: CatalogEntry): number | null {
  return entry.lastOpened ?? entry.mtimeMs ?? null;
}

export interface RepoCatalogPanelProps {
  onOpened: (repo: RepoInfo, status?: WorktreeStatus | null, opts?: { insights?: boolean }) => void;
  store?: RepoCatalogStore;
  /** 隐藏面板头部的「GitHub 导入」按钮（极简欢迎页已在主操作区提供同一入口）。 */
  hideGithubImport?: boolean;
}

/**
 * 本地项目目录面板：固定/最近/扫描发现统一列出，可搜索、筛选、置顶、打开与重新扫描。
 * 欢迎页极简/专业模式共用；状态与扫描生命周期在 RepoCatalogStore，本组件只管交互与呈现。
 */
export function RepoCatalogPanel({ onOpened, store = repoCatalogStore, hideGithubImport = false }: RepoCatalogPanelProps) {
  const snap = useRepoCatalog(store);
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [activePath, setActivePath] = useState<string | null>(null);
  const [error, setError] = useState<PlainError | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [ghOpen, setGhOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const bootedRef = useRef(false);
  const uid = useId().replace(/:/g, '');
  const titleId = `cat-title-${uid}`;
  const listId = `cat-list-${uid}`;
  const optionId = (index: number) => `cat-opt-${uid}-${index}`;

  const scanning = snap.scan?.status === 'running';
  const scan = snap.scan;

  // 自动全盘扫描：全部磁盘尚未完整扫描过时触发；每次页面加载只触发一次。
  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      if (bootedRef.current) return;
      bootedRef.current = true;
      await store.ensureFresh(false);
      if (cancelled) return;
      const current = store.getSnapshot();
      if (!current.loaded) return;
      const fullDone = current.scanScope === 'all' && current.scannedAt != null;
      if (!fullDone && claimAutoScan()) {
        await store.scan({ scope: 'all' });
      }
    };
    void boot();
    return () => {
      cancelled = true;
      bootedRef.current = false;
      // 扫描属于全局目录状态：页面切走（打开项目/打开 GitHub 导入）时继续在后台完成。
    };
  }, [store]);

  const query = useMemo(() => new RepoQuery(text, filter), [text, filter]);
  const entries = useMemo(() => entriesWithLiveScan(snap), [snap]);
  const savedPaths = useMemo(() => new Set(snap.entries.map((entry) => entry.path)), [snap.entries]);
  const list = useMemo(() => query.apply(entries), [query, entries]);
  const counts = useMemo(() => RepoQuery.counts(entries), [entries]);

  // 过滤后当前高亮项消失时清掉，避免 Enter 打开看不见的行。
  useEffect(() => {
    if (activePath && !list.some((entry) => entry.path === activePath)) setActivePath(null);
  }, [list, activePath]);

  const activeIndex = activePath ? list.findIndex((entry) => entry.path === activePath) : -1;
  const activeEntry = activeIndex >= 0 ? list[activeIndex] : null;
  const initialLoading = !snap.loaded && !snap.error;
  const initialError = !snap.loaded && snap.error != null;
  const loadedError = snap.loaded && snap.error != null;
  const showRows = snap.loaded && list.length > 0;
  const showEmpty = snap.loaded && list.length === 0;
  const scanDone = snap.scannedAt != null || scan?.status === 'done';
  const showScanStatus = scan != null && (
    scanning
    || scan.status === 'cancelled'
    || (scan.status === 'done' && !scan.complete)
  );

  const moveActive = (direction: 1 | -1 | 'first' | 'last') => {
    if (list.length === 0) return;
    let nextIndex: number;
    if (direction === 'first') nextIndex = 0;
    else if (direction === 'last') nextIndex = list.length - 1;
    else if (activeIndex < 0) nextIndex = direction === 1 ? 0 : list.length - 1;
    else nextIndex = Math.min(list.length - 1, Math.max(0, activeIndex + direction));
    setActivePath(list[nextIndex].path);
  };

  const handleOpen = async (entry: CatalogEntry) => {
    if (!entry.openable || snap.openingPath) return;
    setError(null);
    try {
      const result = await store.open(entry.path);
      onOpened(result.repo, result.status);
    } catch (err) {
      setError(plainError(err, '打不开这个项目，请再试一次。'));
      void store.refresh();
    }
  };

  const handlePin = async (entry: CatalogEntry) => {
    if (snap.pendingPaths.includes(entry.path)) return;
    setError(null);
    try {
      await store.togglePin(entry.path);
    } catch (err) {
      setError(plainError(err, entry.pinned ? '取消固定没有成功，请再试一次。' : '固定没有成功，请再试一次。'));
    }
  };

  const handleRemove = async (entry: CatalogEntry) => {
    if (snap.pendingPaths.includes(entry.path)) return;
    setError(null);
    try {
      await store.removeRecent(entry.path);
    } catch (err) {
      setError(plainError(err, '移除记录没有成功，请再试一次。'));
      void store.refresh();
    }
  };

  const handleScan = () => {
    setError(null);
    void store.scan({ scope: 'all', preempt: true });
  };

  const handleCancelScan = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await store.cancelScan();
    } finally {
      setCancelling(false);
    }
  };

  const handleSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveActive(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        moveActive(-1);
        break;
      case 'Home':
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        moveActive('first');
        break;
      case 'End':
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        moveActive('last');
        break;
      case 'Enter':
        if (activeEntry?.openable) {
          event.preventDefault();
          void handleOpen(activeEntry);
        }
        break;
      case 'Escape':
        if (text) {
          event.preventDefault();
          setText('');
        }
        break;
      default:
        break;
    }
  };

  const clearSearch = () => {
    setText('');
    inputRef.current?.focus();
  };

  return (
    <>
    <section className="cat" aria-labelledby={titleId} aria-busy={initialLoading || scanning || snap.loading}>
      <div className="cat-head">
        <h2 className="cat-head__title" id={titleId}>
          项目
          {snap.loaded && <span className="cat-head__count">{entries.length}</span>}
        </h2>
        <div className="cat-head__actions">
          {!hideGithubImport && (
            <button
              type="button"
              className="cat-scan cat-gh"
              onClick={() => setGhOpen(true)}
              aria-label="从 GitHub 导入项目"
              title="从 GitHub 导入项目"
            >
              <Github size={12} aria-hidden="true" />
              <span>GitHub 导入</span>
            </button>
          )}
          <button
            type="button"
            className="cat-scan"
            onClick={handleScan}
            disabled={scanning || snap.loading || cancelling}
            aria-label={scanning ? '正在扫描全部磁盘' : scanDone ? '重新扫描全部磁盘' : '扫描全部磁盘'}
            title={scanning ? '正在扫描全部磁盘' : scanDone ? '重新扫描全部磁盘' : '扫描全部磁盘'}
          >
            {scanning
              ? <Loader2 className="cat-spin" size={12} aria-hidden="true" />
              : <RefreshCw size={12} aria-hidden="true" />}
            <span>{scanning ? '正在扫描…' : scanDone ? '重新扫描' : '扫描全部磁盘'}</span>
          </button>
        </div>
      </div>

      <div className="cat-bar">
        <div className="cat-search">
          <Search className="cat-search__icon" size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="sm-input cat-search__input"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleSearchKey}
            placeholder="搜索项目名或路径"
            aria-label="搜索项目"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showRows}
            aria-haspopup="listbox"
            aria-controls={showRows ? listId : undefined}
            aria-activedescendant={showRows && activeIndex >= 0 ? optionId(activeIndex) : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          {text && (
            <button
              type="button"
              className="cat-search__clear"
              onClick={clearSearch}
              aria-label="清空搜索"
              title="清空搜索"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="cat-chips" role="group" aria-label="筛选项目">
        {FILTERS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className={'cat-chip' + (filter === key ? ' cat-chip--on' : '')}
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
          >
            <span>{label}</span>
            <span className="cat-chip__count">{counts[key]}</span>
          </button>
        ))}
        <span className="cat-count" role="status" aria-live="polite" aria-atomic="true">
          {snap.loaded ? `${list.length} / ${entries.length}` : ''}
        </span>
      </div>

      {showScanStatus && scan && (
        <div className="cat-status" role="status" aria-live="polite" aria-atomic="true">
          {scanning ? (
            <>
              <Loader2 className="cat-spin cat-status__icon" size={12} aria-hidden="true" />
              <span className="cat-status__text">
                正在扫描全部磁盘 · 已找到 {scan.repos.length} 个 · 已查看 {scan.visitedDirs} 个目录
              </span>
              <button
                type="button"
                className="cat-linkbtn"
                onClick={() => void handleCancelScan()}
                disabled={cancelling}
              >
                {cancelling ? '正在取消…' : '取消'}
              </button>
            </>
          ) : scan.status === 'cancelled' ? (
            <span className="cat-status__text">
              扫描已取消{scan.repos.length > 0 ? `，本轮已找到 ${scan.repos.length} 个` : ''}
            </span>
          ) : (
            <span className="cat-status__text">
              扫描未完成{scan.repos.length > 0 ? `，已找到 ${scan.repos.length} 个项目` : ''}
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="cat-error">
          <SmError error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {snap.scanError != null && (
        <div className="cat-error">
          <SmError
            error={plainError(snap.scanError, '扫描本机项目没有完成，请再试一次。')}
            onDismiss={() => store.clearScanError()}
          />
        </div>
      )}

      {initialError && (
        <div className="cat-error">
          <SmError error={plainError(snap.error, '读取项目列表失败，请再试一次。')} />
          <button
            type="button"
            className="cat-retry"
            onClick={() => void store.refresh()}
            disabled={snap.loading}
          >
            {snap.loading ? '正在重试…' : '重试'}
          </button>
        </div>
      )}

      {loadedError && (
        <div className="cat-error">
          <SmError error={plainError(snap.error, '刷新项目列表失败，显示的是上次结果。')} />
          <button
            type="button"
            className="cat-retry"
            onClick={() => void store.refresh()}
            disabled={snap.loading}
          >
            {snap.loading ? '正在重试…' : '重试'}
          </button>
        </div>
      )}

      {initialLoading && (
        <div className="cat-loading" role="status">
          <Loader2 className="cat-spin" size={14} aria-hidden="true" />
          <span>正在读取项目…</span>
        </div>
      )}

      {showRows && (
        <div className="cat-list" id={listId} role="listbox" aria-label="项目">
          {list.map((entry, index) => {
            const active = entry.path === activePath;
            const missing = !entry.exists || entry.kind === 'missing';
            const bare = !missing && (entry.bare || entry.kind === 'bare');
            const badge = statusLabel(entry);
            const badgeTone = missing ? 'cat-badge--bad' : 'cat-badge--warn';
            const discovered = entry.sources.includes('discovered');
            const canRemove = entry.sources.includes('recent') || entry.sources.includes('pinned');
            const pinPending = snap.pendingPaths.includes(entry.path);
            const opening = snap.openingPath === entry.path;
            const openingOther = snap.openingPath != null && !opening;
            const timeMs = entryTime(entry);
            const timeIso = timeMs != null ? new Date(timeMs).toISOString() : null;
            const location = discovered ? (parentPath(entry.path) ?? entry.path) : entry.path;
            return (
              <div
                key={entry.path}
                className={
                  'cat-row'
                  + (active ? ' cat-row--active' : '')
                  + (missing ? ' cat-row--missing' : badge ? ' cat-row--bad' : '')
                }
                role="presentation"
                onMouseEnter={() => {
                  if (entry.openable && activePath !== entry.path) setActivePath(entry.path);
                }}
              >
                <button
                  type="button"
                  id={optionId(index)}
                  role="option"
                  aria-selected={active}
                  aria-disabled={!entry.openable || undefined}
                  aria-label={entry.openable
                    ? `打开 ${entry.name}，${entry.path}`
                    : `${entry.name}，${entry.path}，${badge ?? '无法打开'}`}
                  className="cat-row__main"
                  disabled={!entry.openable || openingOther}
                  title={entry.openable ? `打开 ${entry.path}` : entry.path}
                  onClick={() => void handleOpen(entry)}
                >
                  {opening
                    ? <Loader2 className="cat-row__icon cat-spin" size={15} aria-hidden="true" />
                    : missing
                      ? <FolderOpen className="cat-row__icon" size={15} aria-hidden="true" />
                      : <FolderGit2 className="cat-row__icon" size={15} aria-hidden="true" />}
                  <span className="cat-row__body">
                    <span className="cat-row__line">
                      <span className="cat-row__name">{entry.name}</span>
                      {badge && <span className={`cat-badge ${badgeTone}`}>{badge}</span>}
                      {discovered && <span className="cat-badge cat-badge--disc">本机</span>}
                    </span>
                    <span className="cat-row__path" title={entry.path}>{location}</span>
                  </span>
                  {timeIso && (
                    <span className="cat-row__time" title={fmtDate(timeIso)}>
                      {relTime(timeIso)}
                    </span>
                  )}
                </button>
                <div className="cat-row__actions">
                  {(entry.openable || entry.pinned) && savedPaths.has(entry.path) && (
                    <button
                      type="button"
                      className={'cat-iconbtn cat-star' + (entry.pinned ? ' cat-star--on' : '')}
                      aria-pressed={entry.pinned}
                      aria-label={entry.pinned ? `取消固定 ${entry.name}` : `固定 ${entry.name}`}
                      title={entry.pinned ? '取消固定' : '固定'}
                      disabled={pinPending || (!entry.openable && !entry.pinned)}
                      onClick={() => void handlePin(entry)}
                    >
                      <Star size={14} fill={entry.pinned ? 'currentColor' : 'none'} aria-hidden="true" />
                    </button>
                  )}
                  {canRemove && (
                    <button
                      type="button"
                      className="cat-iconbtn cat-remove"
                      aria-label={`移除 ${entry.name} 的记录`}
                      title="移除记录"
                      disabled={pinPending}
                      onClick={() => void handleRemove(entry)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showEmpty && (
        <div className="cat-empty" role="status">
          {entries.length > 0
            ? '没有匹配的项目'
            : scanning
              ? '正在查找本机项目…'
              : '还没有项目'}
        </div>
      )}

      {snap.loaded && (snap.scannedAt != null || snap.truncated || snap.errors.length > 0) && (
        <div className="cat-meta">
          {snap.scannedAt != null && (
            <span className="cat-meta__time">已扫描 {fmtDate(snap.scannedAt)}</span>
          )}
          {snap.scanScope === 'all' && (
            <span className="cat-badge cat-badge--disc">全部磁盘</span>
          )}
          {snap.truncated && (
            <span className="cat-badge cat-badge--warn">
              <AlertTriangle size={10} aria-hidden="true" />
              部分结果
            </span>
          )}
          {snap.errors.length > 0 && (
            <details className="cat-details">
              <summary>扫描问题 {snap.errors.length}</summary>
              <ul>
                {snap.errors.map((err, index) => (
                  <li key={`${err.path}:${index}`}>
                    <span className="cat-mono">{err.path}</span>
                    {err.message ? ` — ${err.message}` : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
    {ghOpen && (
      <GithubImportModal
        onClose={() => setGhOpen(false)}
        onOpened={(repo, status, opts) => { setGhOpen(false); onOpened(repo, status, opts); }}
      />
    )}
    </>
  );
}
