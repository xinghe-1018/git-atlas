import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, CheckCircle2, Cloud, CloudOff,
  FileText, GitBranch, GitCompareArrows, HardDrive, Loader2, RefreshCw,
} from 'lucide-react';
import type { RepoInfo } from '@shared/types';
import { ApiError, api, errorText, type CompareFileResult, type ProjectCompareResult } from '../api';
import { fmtDate, relTime, shortSha } from '../lib/format';
import { DiffView } from '../components/DiffView';
import { plainError, type PlainError } from './simple/shared';

const STATUS_LABEL: Record<string, string> = {
  added: '新增', modified: '修改', deleted: '删除', renamed: '重命名',
  copied: '复制', typechange: '类型变更', binary: '二进制',
};

function statusLabel(s: string): string {
  return STATUS_LABEL[s] || s;
}

function commitTime(iso?: string | null): string {
  if (!iso) return '';
  return relTime(iso);
}

interface CompareError { pe: PlainError; code?: string }

export function ProjectCompareView({ repo, info, dirty = 0, revision, onOpenRemotes }: {
  repo: string;
  info?: RepoInfo | null;
  dirty?: number;
  revision?: number;
  onOpenRemotes?: () => void;
}) {
  const [remote, setRemote] = useState('');
  const [branch, setBranch] = useState('');
  const [data, setData] = useState<ProjectCompareResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<CompareError | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileDiff, setFileDiff] = useState<CompareFileResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const seq = useRef(0);
  const fileSeq = useRef(0);
  const stateRef = useRef({ remote: '', branch: '', data: null as ProjectCompareResult | null });
  stateRef.current = { remote, branch, data };

  const load = useCallback(async (opts: { remote?: string; branch?: string; fetch?: boolean } = {}) => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.projectCompare(repo, {
        remote: opts.remote ?? (stateRef.current.remote || undefined),
        branch: opts.branch ?? (stateRef.current.branch || undefined),
        fetch: opts.fetch !== false,
      });
      if (my !== seq.current) return;
      setData(res);
      setRemote(res.cloud.remote);
      setBranch(res.cloud.branch);
    } catch (e) {
      if (my !== seq.current) return;
      const code = e instanceof ApiError ? e.code : undefined;
      setError({ pe: plainError(e, '无法读取项目对比。'), code });
      const prev = stateRef.current.data;
      if (prev) { setRemote(prev.cloud.remote); setBranch(prev.cloud.branch); }
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [repo]);

  // Initial load and external refresh: fetch cloud once, then compare with local HEAD.
  useEffect(() => {
    void load({ fetch: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, revision]);

  // Pick the first changed file after every successful compare.
  useEffect(() => {
    setSelectedPath(data?.files[0]?.path ?? null);
    setFileDiff(null);
    setFileError(null);
  }, [data]);

  // Load the selected file patch between the cloud tree and the local tree.
  useEffect(() => {
    if (!data || !selectedPath) {
      setFileDiff(null);
      setFileLoading(false);
      return;
    }
    const my = ++fileSeq.current;
    setFileLoading(true);
    setFileError(null);
    setFileDiff(null);
    api.compareFile(repo, data.cloud.sha, data.local.sha, selectedPath, 'commit')
      .then((r) => { if (my === fileSeq.current) setFileDiff(r); })
      .catch((e) => { if (my === fileSeq.current) setFileError(plainError(e, '读取文件差异失败。').title); })
      .finally(() => { if (my === fileSeq.current) setFileLoading(false); });
  }, [repo, data, selectedPath]);

  function changeRemote(next: string) {
    if (!next || next === remote) return;
    setRemote(next);
    setBranch('');
    void load({ remote: next, branch: '', fetch: true });
  }

  function changeBranch(next: string) {
    if (!next || next === branch) return;
    setBranch(next);
    void load({ remote: remote || undefined, branch: next, fetch: false });
  }

  const sameContent = Boolean(data) && data!.files.length === 0;
  const sameAll = Boolean(data) && sameContent && data!.stats.ahead === 0 && data!.stats.behind === 0;
  const noRemote = error?.code === 'NO_REMOTE';
  const dirtyLabel = dirty > 0 ? `另有 ${dirty} 个未保存的修改` : '';

  return (
    <section className="pjc ins" aria-label="项目对比" aria-busy={loading}>
      <header className="ins-head">
        <div className="ins-head__main">
          <div className="ins-head__text">
            <div className="ins-head__title-row">
              <h2 className="ins-title">项目对比</h2>
              <span className="pjc-badge"><GitCompareArrows size={11} /> 本地 ↔ 云端</span>
              <div className="ins-head__actions">
                {data && <span className="ins-updated" title={fmtDate(data.checkedAt)}>{relTime(data.checkedAt)}检查</span>}
                <button
                  type="button"
                  className="sm-btn sm-btn--secondary sm-btn--sm"
                  onClick={() => { void load({ remote: remote || undefined, branch: branch || undefined, fetch: true }); }}
                  disabled={loading}
                  title="获取云端最新内容并重新对比"
                >
                  <RefreshCw size={12} className={loading ? 'sm-spin' : undefined} /> {loading ? '检查中' : '重新检查'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>

      {noRemote ? (
        <div className="pjc-empty" role="status">
          <span className="pjc-empty__icon"><CloudOff size={22} /></span>
          <h3>这个项目还没有连接云端</h3>
          {onOpenRemotes && (
            <button type="button" className="sm-btn sm-btn--primary sm-btn--sm" onClick={onOpenRemotes}>
              <Cloud size={13} /> 连接远端
            </button>
          )}
        </div>
      ) : error ? (
        <div className="ins-alert ins-alert--error pjc-error" role="alert">
          <AlertTriangle size={14} />
          <div className="pjc-error__body">
            <span>{error.pe.title}</span>
            {error.pe.detail && (
              <details className="pjc-detail">
                <summary>详情</summary>
                <pre>{error.pe.detail}</pre>
              </details>
            )}
          </div>
          <button type="button" className="sm-btn sm-btn--secondary sm-btn--sm" onClick={() => { void load({ fetch: false }); }}>重试</button>
        </div>
      ) : loading && !data ? (
        <div className="ins-loading"><Loader2 size={15} className="sm-spin" /> 正在连接云端…</div>
      ) : data ? (
        <>
          {data.fetchError && (
            <div className="ins-alert ins-alert--warn pjc-fetchwarn" role="status">
              <AlertTriangle size={14} />
              <span>无法连接云端，以下为上次同步的内容。</span>
              <details className="pjc-detail pjc-detail--inline">
                <summary>详情</summary>
                <pre>{data.fetchError}</pre>
              </details>
            </div>
          )}

          <div className="pjc-toolbar">
            <label className="pjc-select">
              <span className="pjc-select__tag"><Cloud size={11} /> 云端</span>
              <select
                value={remote || data.cloud.remote}
                onChange={(e) => changeRemote(e.target.value)}
                disabled={loading || data.remotes.length <= 1}
                aria-label="云端远端"
              >
                {data.remotes.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
              </select>
            </label>
            <label className="pjc-select">
              <span className="pjc-select__tag"><GitBranch size={11} /> 分支</span>
              <select
                value={branch || data.cloud.branch}
                onChange={(e) => changeBranch(e.target.value)}
                disabled={loading || data.branches.length === 0}
                aria-label="云端分支"
              >
                {data.branches.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
            </label>
            {data.fetched && <span className="pjc-checked"><CheckCircle2 size={11} /> 已获取云端最新内容</span>}
          </div>

          <div className="pjc-sides">
            <div className="pjc-side pjc-side--local">
              <div className="pjc-side__top">
                <span className="pjc-side__place"><HardDrive size={13} /> 本地</span>
                <span className="pjc-branch-pill"><GitBranch size={11} /> {data.local.branch}</span>
                {data.local.detached && <span className="pjc-tag pjc-tag--warn">HEAD 分离</span>}
                {data.local.ref === data.local.branch && !data.local.detached && <span className="pjc-sha">{shortSha(data.local.sha)}</span>}
              </div>
              <div className="pjc-side__subject" title={data.local.commit?.subject}>{data.local.commit?.subject ?? '—'}</div>
              <div className="pjc-side__meta">
                {data.local.commit && <span>{data.local.commit.author.name} · {commitTime(data.local.commit.date)}</span>}
                {dirtyLabel && <span className="pjc-tag pjc-tag--warn">{dirtyLabel}</span>}
              </div>
            </div>
            <div className="pjc-vs" aria-hidden="true"><ArrowLeftRight size={15} /></div>
            <div className="pjc-side pjc-side--cloud">
              <div className="pjc-side__top">
                <span className="pjc-side__place"><Cloud size={13} /> 云端</span>
                <span className="pjc-branch-pill"><GitBranch size={11} /> {data.cloud.ref}</span>
                <span className="pjc-sha">{shortSha(data.cloud.sha)}</span>
              </div>
              <div className="pjc-side__subject" title={data.cloud.commit?.subject}>{data.cloud.commit?.subject ?? '—'}</div>
              <div className="pjc-side__meta">
                {data.cloud.commit && <span>{data.cloud.commit.author.name} · {commitTime(data.cloud.commit.date)}</span>}
              </div>
            </div>
          </div>

          <div className={`pjc-verdict ${sameAll ? 'pjc-verdict--ok' : sameContent ? 'pjc-verdict--info' : 'pjc-verdict--diff'}`} role="status">
            {sameAll ? (
              <><CheckCircle2 size={15} /> <span>本地和云端完全一致</span></>
            ) : sameContent ? (
              <><CheckCircle2 size={15} /> <span>文件内容相同，提交记录不同</span></>
            ) : (
              <>
                <GitCompareArrows size={15} />
                <span>
                  {data.stats.ahead > 0 && `本地多 ${data.stats.ahead} 次保存`}
                  {data.stats.ahead > 0 && data.stats.behind > 0 && '，'}
                  {data.stats.behind > 0 && `云端多 ${data.stats.behind} 次保存`}
                  {(data.stats.ahead > 0 || data.stats.behind > 0) && '；'}
                  {data.stats.files > 0 ? `${data.stats.files} 个文件不同` : '文件内容相同'}
                  {data.stats.files > 0 && `（+${data.stats.additions} −${data.stats.deletions}）`}
                </span>
              </>
            )}
          </div>

          {(data.ahead.length > 0 || data.behind.length > 0) && (
            <div className="pjc-commits">
              <section className="pjc-panel" aria-label="本地独有的提交">
                <header className="pjc-panel__head">
                  <span className="pjc-panel__title pjc-panel__title--local"><ArrowUpFromLine size={12} /> 本地有、云端没有</span>
                  <span className="pjc-count">{data.stats.ahead}</span>
                </header>
                {data.ahead.length === 0 ? (
                  <div className="pjc-none">没有</div>
                ) : (
                  <ul className="pjc-commitlist">
                    {data.ahead.slice(0, 8).map((c) => (
                      <li key={c.sha} className="pjc-commit">
                        <span className="pjc-commit__sha">{c.shortSha}</span>
                        <span className="pjc-commit__subject" title={c.subject}>{c.subject}</span>
                        <span className="pjc-commit__meta">{c.author.name} · {relTime(c.date)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {data.stats.ahead > 8 && <div className="pjc-more">另有 {data.stats.ahead - 8} 次保存</div>}
              </section>
              <section className="pjc-panel" aria-label="云端独有的提交">
                <header className="pjc-panel__head">
                  <span className="pjc-panel__title pjc-panel__title--cloud"><ArrowDownToLine size={12} /> 云端有、本地没有</span>
                  <span className="pjc-count">{data.stats.behind}</span>
                </header>
                {data.behind.length === 0 ? (
                  <div className="pjc-none">没有</div>
                ) : (
                  <ul className="pjc-commitlist">
                    {data.behind.slice(0, 8).map((c) => (
                      <li key={c.sha} className="pjc-commit">
                        <span className="pjc-commit__sha">{c.shortSha}</span>
                        <span className="pjc-commit__subject" title={c.subject}>{c.subject}</span>
                        <span className="pjc-commit__meta">{c.author.name} · {relTime(c.date)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {data.stats.behind > 8 && <div className="pjc-more">另有 {data.stats.behind - 8} 次保存</div>}
              </section>
            </div>
          )}

          <section className="pjc-files" aria-label="文件差异">
            <header className="pjc-files__head">
              <div className="pjc-files__title">
                <FileText size={13} /> 文件差异
                <span className="pjc-files__hint">云端 → 本地</span>
              </div>
              <div className="pjc-files__stats">
                <span>{data.stats.files} 个文件</span>
                <span className="stat-add">+{data.stats.additions}</span>
                <span className="stat-del">−{data.stats.deletions}</span>
              </div>
            </header>
            {data.files.length === 0 ? (
              <div className="pjc-files__empty">
                <CheckCircle2 size={15} /> 没有文件差异
              </div>
            ) : (
              <div className="pjc-body">
                <div className="pjc-filelist" role="listbox" aria-label="有差异的文件">
                  {data.files.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      role="option"
                      aria-selected={selectedPath === f.path}
                      className={`pjc-file${selectedPath === f.path ? ' is-active' : ''}`}
                      onClick={() => setSelectedPath(f.path)}
                      title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                    >
                      <span className="pjc-file__top">
                        <span className={`cmp-st cmp-st--${f.status}`}>{statusLabel(f.status)}</span>
                        <span className="pjc-file__path">{f.path}</span>
                      </span>
                      <span className="pjc-file__bottom">
                        {f.oldPath && <span className="pjc-file__old">{f.oldPath}</span>}
                        <span className="pjc-file__stat">
                          {f.binary ? <span>二进制</span> : (<><span className="stat-add">+{f.additions}</span><span className="stat-del">−{f.deletions}</span></>)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
                <div className="pjc-diff">
                  {selectedPath && (
                    <div className="pjc-diff__head">
                      <span className="pjc-diff__path">{selectedPath}</span>
                      {fileDiff && !fileDiff.binary && (
                        <span className="pjc-diff__stat"><span className="stat-add">+{fileDiff.additions}</span><span className="stat-del">−{fileDiff.deletions}</span></span>
                      )}
                    </div>
                  )}
                  {fileLoading ? (
                    <div className="pjc-diff__state"><Loader2 size={14} className="sm-spin" /> 正在读取文件差异…</div>
                  ) : fileError ? (
                    <div className="pjc-diff__state pjc-diff__state--error"><AlertTriangle size={14} /> {fileError}</div>
                  ) : fileDiff?.binary ? (
                    <div className="pjc-diff__state">二进制文件，无法显示文本差异。</div>
                  ) : fileDiff ? (
                    <DiffView unified={fileDiff.unified} />
                  ) : (
                    <div className="pjc-diff__state">选择一个文件查看差异</div>
                  )}
                </div>
              </div>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}
