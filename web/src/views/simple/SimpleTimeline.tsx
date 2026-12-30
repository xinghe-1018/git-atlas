import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, FilePlus, FolderOpen, GitCompareArrows, Loader2 } from 'lucide-react';
import type { CommitDetail, CommitSummary } from '@shared/types';
import { api } from '../../api';
import { DiffView } from '../../components/DiffView';
import { fileBase, fileDir, fmtDate, relTime, shortSha } from '../../lib/format';
import type { ViewKey } from '../../view-types';
import { SmError } from './SmError';
import { commitFilePlainStatus, plainError, type PlainError } from './shared';

const PAGE = 20;

type DetailState =
  | { status: 'loading' }
  | { status: 'error'; error: PlainError }
  | { status: 'ok'; detail: CommitDetail };

type DiffState =
  | { status: 'loading' }
  | { status: 'error'; error: PlainError }
  | { status: 'ok'; unified: string; binary: boolean };

/** 版本时间线：一行一次保存，点开看文件，再点文件看具体改动。 */
export function SimpleTimeline({ repo, revision, onNewFile, onOpenPro }: {
  repo: string;
  revision: number;
  onNewFile: () => void;
  onOpenPro?: (view: ViewKey) => void;
}) {
  const [commits, setCommits] = useState<CommitSummary[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<PlainError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, DetailState>>({});
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const [actionError, setActionError] = useState<PlainError | null>(null);

  async function openExternal(target: 'explorer' | 'editor') {
    setActionError(null);
    try {
      await api.openExternal(repo, undefined, target);
    } catch (err) {
      setActionError(plainError(err, target === 'explorer' ? '没能打开资源管理器。' : '没能打开本机编辑器。'));
    }
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await api.log(repo, { limit: PAGE });
        if (!alive) return;
        setCommits(res.commits);
        setHasMore(res.hasMore);
        setLoadError(null);
      } catch (err) {
        if (!alive) return;
        setLoadError(plainError(err, '历史记录没能打开，请再试一次。'));
      }
    })();
    return () => {
      alive = false;
    };
  }, [repo, revision, reloadKey]);

  // 保存或刷新后收起旧详情，避免用户盯着已过期的展开内容。
  useEffect(() => {
    setExpandedSha(null);
    setOpenFile(null);
  }, [repo, revision]);

  async function loadMore() {
    if (!commits || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.log(repo, { limit: PAGE, skip: commits.length });
      setCommits((prev) => {
        const list = prev || [];
        const seen = new Set(list.map((c) => c.sha));
        return [...list, ...res.commits.filter((c) => !seen.has(c.sha))];
      });
      setHasMore(res.hasMore);
      setLoadError(null);
    } catch (err) {
      setLoadError(plainError(err, '更早的记录没能加载，请再试一次。'));
    } finally {
      setLoadingMore(false);
    }
  }

  async function loadDetail(sha: string) {
    setDetails((d) => ({ ...d, [sha]: { status: 'loading' } }));
    try {
      const detail = await api.commitDetail(repo, sha);
      setDetails((d) => ({ ...d, [sha]: { status: 'ok', detail } }));
    } catch (err) {
      setDetails((d) => ({
        ...d,
        [sha]: { status: 'error', error: plainError(err, '这次保存的详情没能打开。') },
      }));
    }
  }

  async function loadDiff(sha: string, path: string) {
    const key = sha + ':' + path;
    setDiffs((d) => ({ ...d, [key]: { status: 'loading' } }));
    try {
      const res = await api.fileDiff(repo, sha, path);
      setDiffs((d) => ({ ...d, [key]: { status: 'ok', unified: res.unified, binary: res.binary } }));
    } catch (err) {
      setDiffs((d) => ({
        ...d,
        [key]: { status: 'error', error: plainError(err, '这个文件的改动没能打开。') },
      }));
    }
  }

  function toggleCommit(sha: string) {
    if (expandedSha === sha) {
      setExpandedSha(null);
      setOpenFile(null);
      return;
    }
    setExpandedSha(sha);
    setOpenFile(null);
    const cur = details[sha];
    if (!cur || cur.status === 'error') void loadDetail(sha);
  }

  function toggleFile(sha: string, path: string) {
    if (openFile === path) {
      setOpenFile(null);
      return;
    }
    setOpenFile(path);
    const key = sha + ':' + path;
    const cur = diffs[key];
    if (!cur || cur.status === 'error') void loadDiff(sha, path);
  }

  return (
    <section className="sm-tl-section" aria-label="版本">
      <div className="sm-tl-head">
        <span className="sm-label">版本</span>
      </div>

      {loadError && !commits && (
        <div className="sm-inline-error">
          <SmError
            error={loadError}
            onDismiss={() => setLoadError(null)}
            repo={repo}
            onDone={() => setReloadKey((k) => k + 1)}
            onOpenRemotes={onOpenPro ? () => onOpenPro('remotes') : undefined}
          />
          <button
            type="button"
            className="sm-textbtn"
            onClick={() => {
              setLoadError(null);
              setReloadKey((k) => k + 1);
            }}
          >
            重新加载
          </button>
        </div>
      )}

      {!commits && !loadError && (
        <div className="sm-loading">
          <Loader2 size={14} className="sm-spin" /> 正在读取历史…
        </div>
      )}

      {commits && commits.length === 0 && (
        <div className="sm-empty sm-empty--project">
          <div className="sm-empty__text">还没有保存过。</div>
          <div className="sm-empty__actions">
            <button type="button" className="sm-btn sm-btn--primary sm-btn--sm" onClick={onNewFile}>
              <FilePlus size={13} aria-hidden="true" /> 新建文件
            </button>
            <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" onClick={() => void openExternal('explorer')}>
              <FolderOpen size={13} aria-hidden="true" /> 在资源管理器中显示
            </button>
            <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" onClick={() => void openExternal('editor')}>
              <ExternalLink size={13} aria-hidden="true" /> 用本机编辑器打开
            </button>
          </div>
          {actionError && <SmError error={actionError} onDismiss={() => setActionError(null)} />}
        </div>
      )}

      {commits && commits.length > 0 && (
        <ol className="sm-timeline">
          {commits.map((c, idx) => {
            const isOpen = expandedSha === c.sha;
            const detailState = details[c.sha];
            const refs = c.refs
              .filter((r) => r.type === 'branch' || r.type === 'tag' || r.type === 'head')
              .slice(0, 2);
            return (
              <li key={c.sha} className={`sm-tl${isOpen ? ' is-open' : ''}`}>
                <div className="sm-tl__rail" aria-hidden="true">
                  <span className={`sm-tl__dot${c.refs.some((r) => r.isHead) ? ' is-head' : ''}`} />
                </div>
                <div className="sm-tl__main">
                  <button
                    type="button"
                    className="sm-tl__row"
                    aria-expanded={isOpen}
                    onClick={() => toggleCommit(c.sha)}
                  >
                    <span className="sm-tl__subject">
                      <span className="sm-tl__subject-text">{c.subject || '（没有说明）'}</span>
                      {c.parents.length > 1 && <span className="sm-ref sm-ref--merge">合并</span>}
                      {refs.map((r) => (
                        <span key={r.type + ':' + r.name} className={`sm-ref sm-ref--${r.type}`}>
                          {r.name}
                        </span>
                      ))}
                    </span>
                    <ChevronDown size={14} className="sm-tl__chev" aria-hidden="true" />
                    <span className="sm-tl__meta">
                      <span className="sm-tl__meta-author">{c.author.name}</span>
                      <span aria-hidden="true">·</span>
                      <span>{relTime(c.date)}</span>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="sm-tl__detail">
                      {(!detailState || detailState.status === 'loading') && (
                        <div className="sm-detail-loading">
                          <Loader2 size={13} className="sm-spin" /> 正在打开…
                        </div>
                      )}
                      {detailState?.status === 'error' && (
                        <div className="sm-inline-error">
                          <SmError error={detailState.error} />
                          <button type="button" className="sm-textbtn" onClick={() => void loadDetail(c.sha)}>
                            重试
                          </button>
                        </div>
                      )}
                      {detailState?.status === 'ok' && (
                        <>
                          <div className="sm-detail__meta">
                            <span className="sm-detail__sha">{shortSha(c.sha)}</span>
                            <span>{fmtDate(detailState.detail.date, true)}</span>
                            <span className="sm-detail__stat--add">+{detailState.detail.stats.insertions}</span>
                            <span className="sm-detail__stat--del">−{detailState.detail.stats.deletions}</span>
                            <span>{detailState.detail.stats.filesChanged} 个文件</span>
                            <button
                              type="button"
                              className="sm-textbtn sm-detail__compare"
                              title={`比较 ${shortSha(c.sha)} 与当前版本`}
                              onClick={() => window.dispatchEvent(new CustomEvent('gitatlas:compare', {
                                detail: { repo, base: c.sha, head: 'HEAD', mode: 'commit' },
                              }))}
                            >
                              <GitCompareArrows size={12} aria-hidden="true" /> 与当前版本比较
                            </button>
                          </div>
                          {detailState.detail.body.trim() && (
                            <p className="sm-detail__body">{detailState.detail.body.trim()}</p>
                          )}
                          {detailState.detail.files.length === 0 ? (
                            <div className="sm-detail__empty">这次保存没有改动文件。</div>
                          ) : (
                            <ul className="sm-detail__files">
                              {detailState.detail.files.map((f) => {
                                const st = commitFilePlainStatus(f.status);
                                const dir = fileDir(f.path);
                                const diffKey = c.sha + ':' + f.path;
                                const diffState = diffs[diffKey];
                                const fileOpen = openFile === f.path;
                                return (
                                  <li key={f.path} className="sm-dfile">
                                    <button
                                      type="button"
                                      className={`sm-dfile__row${fileOpen ? ' is-open' : ''}`}
                                      aria-expanded={fileOpen}
                                      onClick={() => toggleFile(c.sha, f.path)}
                                    >
                                      <ChevronRight size={13} className="sm-dfile__chev" aria-hidden="true" />
                                      <span className={`sm-file__mark sm-file__mark--${st.tone}`}>{st.label}</span>
                                      <span className="sm-dfile__name">{fileBase(f.path)}</span>
                                      {dir && <span className="sm-dfile__dir">{dir}</span>}
                                      <span className="sm-dfile__counts">
                                        {f.binary ? (
                                          <span className="sm-dfile__bin">二进制</span>
                                        ) : (
                                          <>
                                            {f.additions > 0 && <span className="sm-detail__stat--add">+{f.additions}</span>}
                                            {f.deletions > 0 && <span className="sm-detail__stat--del">−{f.deletions}</span>}
                                            {f.additions === 0 && f.deletions === 0 && <span className="sm-detail__stat--none">无变化</span>}
                                          </>
                                        )}
                                      </span>
                                    </button>
                                    {fileOpen && (
                                      <>
                                        {(!diffState || diffState.status === 'loading') && (
                                          <div className="sm-detail-loading">
                                            <Loader2 size={13} className="sm-spin" /> 正在打开…
                                          </div>
                                        )}
                                        {diffState?.status === 'error' && (
                                          <div className="sm-inline-error">
                                            <SmError error={diffState.error} />
                                            <button type="button" className="sm-textbtn" onClick={() => void loadDiff(c.sha, f.path)}>
                                              重试
                                            </button>
                                          </div>
                                        )}
                                        {diffState?.status === 'ok' && (
                                          <div className="sm-diff-wrap">
                                            {diffState.unified ? (
                                              <DiffView unified={diffState.unified} binary={diffState.binary} />
                                            ) : (
                                              <div className="sm-detail__empty">{diffState.binary ? '二进制文件，无法显示具体改动。' : '没有可显示的文本改动。'}</div>
                                            )}
                                          </div>
                                        )}
                                      </>
                                    )}
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {commits && hasMore && (
        <div className="sm-tl-foot">
          <button type="button" className="sm-more-btn" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? <Loader2 size={13} className="sm-spin" /> : null}
            {loadingMore ? '加载中' : '加载更早的版本'}
          </button>
        </div>
      )}
      {loadError && commits && (
        <div className="sm-inline-error">
          <SmError
            error={loadError}
            onDismiss={() => setLoadError(null)}
            repo={repo}
            onDone={() => setReloadKey((k) => k + 1)}
            onOpenRemotes={onOpenPro ? () => onOpenPro('remotes') : undefined}
          />
          <button type="button" className="sm-textbtn" onClick={() => void loadMore()}>
            重试
          </button>
        </div>
      )}
    </section>
  );
}
