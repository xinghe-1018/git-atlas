import { useEffect, useMemo, useState } from 'react';
import { FileText, History, RefreshCw, RotateCcw } from 'lucide-react';
import type { LogResult } from '@shared/types';
import { api, errorText } from '../api';
import { isAbortError } from '../lib/query';
import { fmtDate, relTime } from '../lib/format';
import { Modal } from './Modal';
import { DiffView } from './DiffView';
import { ErrorNextSteps } from './ErrorNextSteps';
import { useConfirm } from './Confirm';
import { useToast } from './Toast';
import { EmptyState, Spinner } from './ui';

export interface FileHistoryModalProps {
  repo: string;
  path: string;
  onClose: () => void;
  onRefresh?: () => void;
}

/** Modal listing every commit that touched a file; click a commit to view its diff, or restore the file to that version. */
export function FileHistoryModal({ repo, path, onClose, onRefresh }: FileHistoryModalProps) {
  const confirm = useConfirm();
  const toast = useToast();

  const [data, setData] = useState<LogResult | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<unknown>(null);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  const [diff, setDiff] = useState<{ path: string; unified: string; binary: boolean } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<unknown>(null);
  const [restoring, setRestoring] = useState<string | null>(null);

  // Reset when the target file changes.
  useEffect(() => {
    setData(null);
    setListError(null);
    setSelectedSha(null);
    setDiff(null);
    setDiffError(null);
    setListLoading(true);
  }, [repo, path]);

  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    setListLoading(true);
    setListError(null);
    api.fileHistory(repo, path)
      .then((res) => {
        if (cancelled || ac.signal.aborted) return;
        setData(res);
        setSelectedSha((prev) => (prev && res.commits.some((c) => c.sha === prev) ? prev : (res.commits[0]?.sha ?? null)));
        setListLoading(false);
      })
      .catch((e) => {
        if (cancelled || ac.signal.aborted || isAbortError(e)) return;
        setListError(e);
        setListLoading(false);
      });
    return () => { cancelled = true; ac.abort(); };
  }, [repo, path, nonce]);

  // Lazy-load the diff for the selected commit (author date / metadata stay from the list).
  useEffect(() => {
    if (!selectedSha) {
      setDiff(null);
      setDiffError(null);
      setDiffLoading(false);
      return undefined;
    }
    const ac = new AbortController();
    setDiff(null);
    setDiffError(null);
    setDiffLoading(true);
    api.fileDiff(repo, selectedSha, path, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        setDiff(res);
        setDiffLoading(false);
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbortError(e)) return;
        setDiffError(e);
        setDiffLoading(false);
      });
    return () => ac.abort();
  }, [repo, path, selectedSha, nonce]);

  const commits = data?.commits ?? [];
  const selected = useMemo(() => commits.find((c) => c.sha === selectedSha) ?? null, [commits, selectedSha]);

  const restart = () => setNonce((n) => n + 1);

  const restore = async (sha: string) => {
    if (restoring) return;
    const ok = await confirm({
      title: '恢复到此版本？',
      message: '文件会变成这个版本的内容，当前改动会被覆盖（可撤销）。',
      confirmLabel: '恢复到此版本',
      danger: true,
    });
    if (!ok) return;
    setRestoring(sha);
    try {
      const res = await api.restoreFile(repo, path, sha, true);
      toast.success('已恢复文件', res.message || undefined, {
        label: '撤销',
        onClick: async () => {
          try {
            await api.undoLast(repo);
            onRefresh?.();
            restart();
          } catch (e) {
            toast.error('撤销失败', errorText(e));
          }
        },
      });
      onRefresh?.();
      restart();
    } catch (e) {
      toast.error('恢复文件失败', errorText(e));
    } finally {
      setRestoring(null);
    }
  };

  // Image diffs use the commit's first parent as the old blob (root commit => added image).
  const oldImageSha = selected && selected.parents.length > 0 ? selected.parents[0] : null;

  return (
    <Modal title="文件历史" icon={<History size={15} />} size="wide" onClose={onClose}>
      <div className="fhist">
        <div className="fhist-path">
          <FileText size={13} aria-hidden="true" />
          <span className="mono ellipsis" title={path}>{path}</span>
          <span className="spacer" />
          <button type="button" className="icon-btn icon-btn--sm" title="刷新文件历史" aria-label="刷新文件历史" onClick={restart} disabled={listLoading}>
            <RefreshCw size={13} />
          </button>
        </div>

        <div className="fhist-body">
          <div className="fhist-list" role="list" aria-label="触及该文件的提交">
            {listLoading && commits.length === 0 ? (
              <div className="center-load"><Spinner /> 读取文件历史…</div>
            ) : listError && commits.length === 0 ? (
              <div className="fhist-err">
                <ErrorNextSteps error={listError} repo={repo} compact onRetry={restart} />
              </div>
            ) : commits.length === 0 ? (
              <EmptyState icon={<History size={20} />} title="该文件没有提交历史" />
            ) : (
              <>
                {commits.map((c) => {
                  const active = selectedSha === c.sha;
                  return (
                    <div key={c.sha} className={'fhist-row' + (active ? ' is-active' : '')}>
                      <button
                        type="button"
                        role="listitem"
                        className="fhist-row__main"
                        aria-current={active ? 'true' : undefined}
                        onClick={() => setSelectedSha(c.sha)}
                        title={c.subject}
                      >
                        <span className="fhist-row__subject ellipsis">{c.subject}</span>
                        <span className="fhist-row__meta">
                          <span className="sha">{c.shortSha}</span>
                          <span className="fhist-row__author ellipsis" title={c.author.name + (c.author.email ? ' <' + c.author.email + '>' : '')}>{c.author.name}</span>
                          <span className="fhist-row__time" title={fmtDate(c.date)}>{relTime(c.date)}</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn--sm fhist-row__restore"
                        title={'恢复到此版本（' + c.shortSha + '）'}
                        aria-label={'恢复文件到 ' + c.shortSha}
                        disabled={restoring !== null}
                        onClick={() => void restore(c.sha)}
                      >
                        {restoring === c.sha ? <Spinner size={12} /> : <RotateCcw size={12} />}
                      </button>
                    </div>
                  );
                })}
                {listError && (
                  <div className="fhist-err fhist-err--inline">
                    <ErrorNextSteps error={listError} repo={repo} compact onRetry={restart} />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="fhist-detail">
            {!selectedSha ? (
              <div className="fhist-empty">选择提交查看该文件的改动</div>
            ) : (
              <>
                <div className="fhist-detail__head">
                  <div className="fhist-detail__info">
                    <span className="sha">{selected?.shortSha || selectedSha.slice(0, 7)}</span>
                    <span className="fhist-detail__subject ellipsis" title={selected?.subject}>{selected?.subject || ''}</span>
                    {selected && <span className="fhist-detail__meta muted small">{selected.author.name} · {fmtDate(selected.date)}</span>}
                  </div>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={restoring !== null}
                    onClick={() => void restore(selectedSha)}
                    title="把工作区文件恢复为该提交的版本"
                  >
                    {restoring === selectedSha ? <Spinner size={12} /> : <RotateCcw size={12} />} 恢复到此版本
                  </button>
                </div>
                <div className="fhist-diff">
                  {diffLoading ? (
                    <div className="center-load"><Spinner /> 读取文件差异…</div>
                  ) : diffError ? (
                    <div className="fhist-err">
                      <ErrorNextSteps error={diffError} repo={repo} compact onRetry={restart} />
                    </div>
                  ) : diff ? (
                    <DiffView
                      unified={diff.unified}
                      binary={diff.binary}
                      image={{
                        repo,
                        oldSha: oldImageSha,
                        newSha: selectedSha,
                        path,
                        oldPath: null,
                        binary: diff.binary,
                      }}
                    />
                  ) : (
                    <div className="diff-empty">无法读取该文件的差异。</div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

export default FileHistoryModal;
