import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, FileMinus2, FilePlus2, FileText, History, User } from 'lucide-react';
import type { CommitDetail, CommitSummary } from '@shared/types';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { DiffView } from '../../components/DiffView';
import { Spinner } from '../../components/ui';
import { fmtDate, fileBase, fileDir, relTime } from '../../lib/format';
import { SmError } from './SmError';
import { commitFilePlainStatus, plainError, type PlainError, type SimpleViewProps } from './shared';

const PAGE = 20;
type DiffState = { unified: string; binary: boolean } | { error: string } | 'loading';

export function SimpleHistoryView({ repo, status, revision, goTab }: SimpleViewProps) {
  const [commits, setCommits] = useState<CommitSummary[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);

  const [selected, setSelected] = useState<CommitSummary | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<PlainError | null>(null);
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api.log(repo, { limit: PAGE }).then((res) => {
      if (!alive) return;
      setCommits(res.commits);
      setHasMore(res.hasMore);
    }).catch((e) => {
      if (!alive) return;
      setError(plainError(e, '历史记录没有读出来，请再试一次。'));
      setCommits([]);
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [repo, revision]);

  const loadMore = async () => {
    if (loadingMore || !commits) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.log(repo, { limit: PAGE, skip: commits.length });
      setCommits((prev) => [...(prev || []), ...res.commits]);
      setHasMore(res.hasMore);
    } catch (e) {
      setError(plainError(e, '更早的记录没有读出来，请再试一次。'));
    } finally {
      setLoadingMore(false);
    }
  };

  const openCommit = async (c: CommitSummary) => {
    setSelected(c);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setOpenFile(null);
    setDiffs({});
    try {
      const d = await api.commitDetail(repo, c.sha);
      setDetail(d);
    } catch (e) {
      setDetailError(plainError(e, '这次保存的内容没有读出来，请再试一次。'));
    } finally {
      setDetailLoading(false);
    }
  };

  const closeCommit = () => {
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setOpenFile(null);
    setDiffs({});
  };

  const toggleFile = async (path: string) => {
    if (openFile === path) { setOpenFile(null); return; }
    setOpenFile(path);
    if (diffs[path]) return;
    const sha = selected?.sha;
    if (!sha) return;
    setDiffs((prev) => ({ ...prev, [path]: 'loading' }));
    try {
      const res = await api.fileDiff(repo, sha, path);
      setDiffs((prev) => ({ ...prev, [path]: { unified: res.unified, binary: res.binary } }));
    } catch (e) {
      setDiffs((prev) => ({ ...prev, [path]: { error: plainError(e, '这个文件的改动没有读出来。').title } }));
    }
  };

  const list = commits ?? [];

  return (
    <div className="sm-page">
      <div className="sm-page__head">
        <h1 className="sm-title">历史记录</h1>
      </div>

      {loading && list.length === 0 ? (
        <div className="sm-card sm-loading"><Spinner size={24} /> 正在读取历史记录…</div>
      ) : error && list.length === 0 ? (
        <div className="sm-card">
          <SmError error={error} />
          <button type="button" className="sm-btn sm-btn--secondary sm-btn--block" onClick={() => { setError(null); setLoading(true); api.log(repo, { limit: PAGE }).then((r) => { setCommits(r.commits); setHasMore(r.hasMore); }).catch((e) => { setError(plainError(e, '历史记录没有读出来，请再试一次。')); setCommits([]); }).finally(() => setLoading(false)); }}>
            再试一次
          </button>
        </div>
      ) : list.length === 0 ? (
        <div className="sm-card sm-empty-state">
          <div className="sm-empty-state__icon"><History size={48} /></div>
          <h2 className="sm-title sm-title--center">还没有保存过任何东西</h2>
          {!status?.clean ? (
            <button type="button" className="sm-btn sm-btn--primary sm-btn--xl" onClick={() => goTab('save')}>回去保存修改</button>
          ) : null}
        </div>
      ) : (
        <>
          <ol className="sm-timeline">
            {list.map((c, i) => (
              <li key={c.sha} className="sm-timeline__item">
                <span className={'sm-timeline__dot' + (i === 0 ? ' is-first' : '')} aria-hidden="true" />
                <button type="button" className="sm-timeline__row" onClick={() => void openCommit(c)}>
                  <span className="sm-timeline__body">
                    <span className="sm-timeline__subject">{c.subject}</span>
                    <span className="sm-timeline__meta">
                      <span><User size={16} /> {c.author.name}</span>
                      <span><Clock size={16} /> {relTime(c.date)}</span>
                      {i === 0 && <span className="sm-file-tag sm-file-tag--add">最新</span>}
                    </span>
                  </span>
                  <ChevronRight size={26} className="sm-timeline__chev" />
                </button>
              </li>
            ))}
          </ol>

          {error && <SmError error={error} />}

          {hasMore ? (
            <button type="button" className="sm-btn sm-btn--secondary sm-btn--block sm-more-btn" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? <><Spinner size={22} /> 正在读取…</> : '再往前看'}
            </button>
          ) : (
            <p className="sm-end-note">已经看到最早的一次保存了。</p>
          )}
        </>
      )}

      {selected && (
        <Modal
          title="这次保存改了什么"
          icon={<History size={22} />}
          onClose={closeCommit}
          size="xl"
          footer={<button type="button" className="btn" onClick={closeCommit}>关闭</button>}
        >
          <div className="sm-detail">
            <h2 className="sm-detail__subject">{detail?.subject || selected.subject}</h2>
            <div className="sm-detail__meta">
              <span><User size={18} /> {detail?.author.name || selected.author.name}</span>
              <span><Clock size={18} /> {fmtDate(detail?.date || selected.date, true)}</span>
              <span className="sm-detail__rel">{relTime(detail?.date || selected.date)}</span>
            </div>

            {detail?.body && detail.body.trim() && (
              <pre className="sm-detail__body">{detail.body.trim()}</pre>
            )}

            {detailLoading ? (
              <div className="sm-loading"><Spinner size={24} /> 正在读取这次保存的内容…</div>
            ) : detailError ? (
              <SmError error={detailError} />
            ) : detail ? (
              <>
                <div className="sm-detail__stats">
                  <span>改了 {detail.stats.filesChanged} 个文件</span>
                  <span className="sm-stat-add">增加 {detail.stats.insertions} 行</span>
                  <span className="sm-stat-del">删除 {detail.stats.deletions} 行</span>
                </div>

                {detail.files.length === 0 ? (
                  <div className="sm-empty-inline">这次保存没有改变文件。</div>
                ) : (
                  <ul className="sm-file-list sm-file-list--detail" aria-label="这次保存改动的文件">
                    {detail.files.map((f) => {
                      const st = commitFilePlainStatus(f.status);
                      const Icon = st.label === '新文件' ? FilePlus2 : st.label === '删除了' ? FileMinus2 : FileText;
                      const open = openFile === f.path;
                      const d = diffs[f.path];
                      const dir = fileDir(f.origPath || f.path);
                      const name = f.origPath ? fileBase(f.origPath) + ' → ' + fileBase(f.path) : fileBase(f.path);
                      return (
                        <li key={f.path} className="sm-detail-file">
                          <button type="button" className="sm-file-row sm-file-row--btn" aria-expanded={open} onClick={() => void toggleFile(f.path)}>
                            <span className={'sm-file-row__icon sm-file-row__icon--' + st.tone}><Icon size={24} /></span>
                            <span className="sm-file-row__body">
                              <span className="sm-file-row__name">{name}</span>
                              {dir && <span className="sm-file-row__dir">{dir}</span>}
                            </span>
                            <span className="sm-detail-file__counts">
                              {!f.binary && f.additions > 0 && <span className="sm-stat-add">+{f.additions}</span>}
                              {!f.binary && f.deletions > 0 && <span className="sm-stat-del">−{f.deletions}</span>}
                            </span>
                            <span className="sm-detail-file__chev">{open ? <ChevronDown size={24} /> : <ChevronRight size={24} />}</span>
                          </button>
                          {open && (
                            <div className="sm-diff-wrap">
                              {!d || d === 'loading' ? (
                                <div className="sm-loading"><Spinner size={20} /> 正在读取改动…</div>
                              ) : 'error' in d ? (
                                <div className="sm-inline-error">{d.error}</div>
                              ) : (
                                <DiffView unified={d.unified} binary={d.binary} />
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            ) : null}
          </div>
        </Modal>
      )}
    </div>
  );
}
