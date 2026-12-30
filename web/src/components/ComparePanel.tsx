import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight, ChevronDown, FileText, GitCompareArrows, RefreshCw,
} from 'lucide-react';
import type { BranchInfo, CommitSummary, TagInfo } from '@shared/types';
import { api, errorText, type CompareFileResult, type CompareResult } from '../api';
import { isAbortError } from '../lib/query';
import { fmtDate } from '../lib/format';
import { Modal } from './Modal';
import { DiffView } from './DiffView';
import { ErrorNextSteps } from './ErrorNextSteps';
import { EmptyState, Spinner } from './ui';
import '../compare.css';

export interface ComparePanelProps {
  repo: string;
  base?: string;
  head?: string;
  mode?: 'branch' | 'commit';
  onClose: () => void;
  onDone?: () => void;
}

interface RefOptions {
  branches: BranchInfo[];
  remoteBranches: BranchInfo[];
  tags: TagInfo[];
  commits: CommitSummary[];
}

const EMPTY_OPTS: RefOptions = { branches: [], remoteBranches: [], tags: [], commits: [] };

const STATUS_LABEL: Record<string, string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
  copied: '复制',
  typechange: '类型变更',
  binary: '二进制',
};

function statusLabel(s: string): string {
  return STATUS_LABEL[s] || s;
}

function shortSha(sha?: string | null): string {
  return sha ? sha.slice(0, 7) : '';
}

function shortRef(ref: string): string {
  return ref.length > 18 ? ref.slice(0, 16) + '…' : ref;
}

function defaultBase(o: RefOptions): string {
  const other = o.branches.find((b) => !b.current && !b.gone);
  if (other) return other.name;
  const cur = o.branches.find((b) => b.current);
  if (cur?.upstream) return cur.upstream;
  const rem = o.remoteBranches.find((b) => !b.name.endsWith('/HEAD'));
  if (rem) return rem.name;
  if (o.tags[0]) return o.tags[0].name;
  if (o.commits[1]) return o.commits[1].sha;
  if (o.commits[0]) return o.commits[0].sha;
  return 'HEAD';
}

function RefSelect(props: {
  id: string;
  label: string;
  value: string;
  options: RefOptions;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const { id, label, value, options, onChange, disabled } = props;
  const known = new Set<string>(['HEAD']);
  for (const b of options.branches) known.add(b.name);
  for (const b of options.remoteBranches) known.add(b.name);
  for (const t of options.tags) known.add(t.name);
  for (const c of options.commits) known.add(c.sha);
  const custom = Boolean(value) && !known.has(value);
  const commitOption = (c: CommitSummary) => c.shortSha + '  ' + c.subject;
  return (
    <div className="cmp-ref">
      <label className="cmp-ref__tag" htmlFor={id}>{label}</label>
      <div className="cmp-ref__control">
        <select
          id={id}
          className="cmp-refselect"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          aria-label={label}
          title={value}
        >
          {!value && <option value="">选择引用…</option>}
          {custom && <option value={value}>{/^[0-9a-f]{7,40}$/i.test(value) ? value.slice(0, 10) : shortRef(value)}</option>}
          <option value="HEAD">HEAD（当前）</option>
          {options.branches.length > 0 && (
            <optgroup label="分支">
              {options.branches.map((b) => (
                <option key={'lb:' + b.name} value={b.name}>{b.name + (b.current ? '（当前）' : '')}</option>
              ))}
            </optgroup>
          )}
          {options.remoteBranches.length > 0 && (
            <optgroup label="远程分支">
              {options.remoteBranches.map((b) => (
                <option key={'rb:' + b.name} value={b.name}>{b.name}</option>
              ))}
            </optgroup>
          )}
          {options.tags.length > 0 && (
            <optgroup label="标签">
              {options.tags.map((t) => (
                <option key={'tg:' + t.name} value={t.name}>{t.name}</option>
              ))}
            </optgroup>
          )}
          {options.commits.length > 0 && (
            <optgroup label="最近提交">
              {options.commits.map((c) => (
                <option key={'cm:' + c.sha} value={c.sha}>{commitOption(c)}</option>
              ))}
            </optgroup>
          )}
        </select>
        <ChevronDown size={13} className="cmp-refselect__chev" aria-hidden="true" />
      </div>
    </div>
  );
}

export function ComparePanel({ repo, base, head, mode: modeProp, onClose, onDone }: ComparePanelProps) {
  const [opts, setOpts] = useState<RefOptions | null>(null);
  const [optsLoading, setOptsLoading] = useState(true);
  const [optsError, setOptsError] = useState<string | null>(null);
  const [optsNonce, setOptsNonce] = useState(0);

  const [baseVal, setBaseVal] = useState(base ?? '');
  const [headVal, setHeadVal] = useState(head ?? '');
  const [mode, setMode] = useState<'branch' | 'commit'>(modeProp ?? 'branch');

  const [result, setResult] = useState<CompareResult | null>(null);
  const [cmpLoading, setCmpLoading] = useState(false);
  const [cmpError, setCmpError] = useState<unknown>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [selPath, setSelPath] = useState<string | null>(null);
  const [commitsOpen, setCommitsOpen] = useState(false);

  const [fileData, setFileData] = useState<CompareFileResult | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<unknown>(null);
  const [fileNonce, setFileNonce] = useState(0);

  // Reset the whole panel when the repo or caller-provided refs change.
  useEffect(() => {
    setBaseVal(base ?? '');
    setHeadVal(head ?? '');
    setMode(modeProp ?? 'branch');
    setSelPath(null);
    setCommitsOpen(false);
    setResult(null);
    setCmpError(null);
    setCmpLoading(false);
    setFileData(null);
    setFileError(null);
    setFileLoading(false);
  }, [repo, base, head, modeProp]);

  // Load branches / tags / recent commits in parallel for the pickers.
  useEffect(() => {
    let cancelled = false;
    setOpts(null);
    setOptsLoading(true);
    setOptsError(null);
    const failures: string[] = [];
    const grab = <T,>(p: Promise<T>, label: string): Promise<T | null> => p.catch((e) => {
      failures.push(label + '：' + errorText(e));
      return null;
    });
    void Promise.all([
      grab(api.listBranches(repo), '分支'),
      grab(api.listTags(repo), '标签'),
      grab(api.log(repo, { limit: 60 }), '提交'),
    ]).then(([br, tg, lg]) => {
      if (cancelled) return;
      const next: RefOptions = {
        branches: br?.local ?? [],
        remoteBranches: br?.remote ?? [],
        tags: tg?.tags ?? [],
        commits: lg?.commits ?? [],
      };
      setOpts(next);
      setOptsLoading(false);
      if (failures.length > 0) setOptsError(failures.join('；'));
      setBaseVal((prev) => prev || defaultBase(next));
      setHeadVal((prev) => prev || 'HEAD');
    });
    return () => { cancelled = true; };
  }, [repo, optsNonce]);

  // Run the comparison whenever base/head/mode changes.
  useEffect(() => {
    if (!baseVal || !headVal) {
      setResult(null);
      setCmpError(null);
      setCmpLoading(false);
      return undefined;
    }
    const ac = new AbortController();
    setCmpLoading(true);
    setCmpError(null);
    setSelPath(null);
    setFileData(null);
    setFileError(null);
    setFileLoading(false);
    api.compare(repo, baseVal, headVal, mode, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        setResult(res);
        setCmpLoading(false);
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbortError(e)) return;
        setResult(null);
        setCmpError(e);
        setCmpLoading(false);
      });
    return () => ac.abort();
  }, [repo, baseVal, headVal, mode, reloadNonce]);

  const files = useMemo(() => {
    if (!result) return [];
    return [...result.files].sort((a, b) => a.path.localeCompare(b.path));
  }, [result]);

  const selEntry = useMemo(() => (selPath ? files.find((f) => f.path === selPath) ?? null : null), [files, selPath]);

  // Lazy-load the selected file diff.
  useEffect(() => {
    if (!selPath || !result || !selEntry) {
      setFileData(null);
      setFileError(null);
      setFileLoading(false);
      return undefined;
    }
    const ac = new AbortController();
    setFileData(null);
    setFileError(null);
    setFileLoading(true);
    api.compareFile(repo, baseVal, headVal, selPath, mode, ac.signal)
      .then((d) => {
        if (ac.signal.aborted) return;
        setFileData(d);
        setFileLoading(false);
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbortError(e)) return;
        setFileError(e);
        setFileLoading(false);
      });
    return () => ac.abort();
  }, [repo, baseVal, headVal, mode, selPath, result, fileNonce]);

  const handleClose = () => {
    onClose();
    onDone?.();
  };

  const changeBase = (v: string) => { setBaseVal(v); setSelPath(null); };
  const changeHead = (v: string) => { setHeadVal(v); setSelPath(null); };
  const swap = () => {
    const b = baseVal;
    setBaseVal(headVal);
    setHeadVal(b);
    setSelPath(null);
  };

  const oldSideSha = result
    ? (result.mode === 'branch' ? (result.mergeBase ?? result.base.sha) : result.base.sha)
    : null;

  return (
    <Modal title="版本对比" icon={<GitCompareArrows size={15} />} size="xl" onClose={handleClose}>
      <div className="cmp">
        <div className="cmp-controls">
          <div className="cmp-bar">
            <RefSelect id="cmp-base" label="基准" value={baseVal} options={opts ?? EMPTY_OPTS} onChange={changeBase} />
            <button
              type="button"
              className="icon-btn icon-btn--sm cmp-swap"
              onClick={swap}
              disabled={!baseVal || !headVal}
              title="交换基准与目标"
              aria-label="交换基准与目标"
            ><ArrowLeftRight size={14} /></button>
            <RefSelect id="cmp-head" label="目标" value={headVal} options={opts ?? EMPTY_OPTS} onChange={changeHead} />
          </div>
          <div className="cmp-modes">
            <div className="cmp-seg" role="group" aria-label="比较模式">
              <button
                type="button"
                className={'cmp-seg__btn' + (mode === 'branch' ? ' is-active' : '')}
                aria-pressed={mode === 'branch'}
                onClick={() => setMode('branch')}
                title="按分叉点比较（merge-base）"
              >按分叉点比较</button>
              <button
                type="button"
                className={'cmp-seg__btn' + (mode === 'commit' ? ' is-active' : '')}
                aria-pressed={mode === 'commit'}
                onClick={() => setMode('commit')}
                title="直接比较两个版本"
              >直接比较</button>
            </div>
            {optsLoading && <span className="cmp-inline"><Spinner size={12} /> 加载引用…</span>}
            <span className="spacer" />
            {baseVal && headVal && !cmpLoading && (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                onClick={() => setReloadNonce((n) => n + 1)}
                title="重新比较"
                aria-label="重新比较"
              ><RefreshCw size={13} /></button>
            )}
          </div>
          {optsError && (
            <div className="cmp-warn" role="alert">
              <span className="cmp-warn__msg" title={optsError}>引用加载失败：{optsError}</span>
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setOptsNonce((n) => n + 1)}>
                <RefreshCw size={12} /> 重试
              </button>
            </div>
          )}
        </div>

        {cmpLoading ? (
          <div className="cmp-state"><Spinner /> 比较中…</div>
        ) : cmpError ? (
          <div className="cmp-state cmp-state--error">
            <ErrorNextSteps error={cmpError} repo={repo} compact onRetry={() => setReloadNonce((n) => n + 1)} />
          </div>
        ) : !baseVal || !headVal ? (
          <div className="cmp-state cmp-state--hint">{optsLoading ? '加载引用中…' : '选择基准与目标版本后开始比较。'}</div>
        ) : !result ? (
          <div className="cmp-state"><Spinner /> 比较中…</div>
        ) : (
          <>
            <div className="cmp-summary">
              <span className="cmp-summary__files">{files.length} 个文件</span>
              <span className="stat-add">+{result.stats.additions}</span>
              <span className="stat-del">−{result.stats.deletions}</span>
              <span className="cmp-summary__dot" aria-hidden="true">·</span>
              <button
                type="button"
                className="cmp-commits-btn"
                aria-expanded={commitsOpen}
                onClick={() => setCommitsOpen((v) => !v)}
              >
                {result.stats.commits} 个提交
                <ChevronDown size={12} className={'chev' + (commitsOpen ? ' is-open' : '')} />
              </button>
              {result.mode === 'branch' && result.mergeBase && (
                <span className="cmp-mb mono" title={'分叉点 ' + result.mergeBase}>分叉点 {shortSha(result.mergeBase)}</span>
              )}
              <span className="spacer" />
              <span className="cmp-refs mono" title={result.base.ref + ' → ' + result.head.ref}>
                {shortRef(result.base.ref)} → {shortRef(result.head.ref)}
              </span>
            </div>

            {commitsOpen && (
              <div className="cmp-commits">
                {result.commits.length === 0 ? (
                  <div className="cmp-commits__empty">无提交记录</div>
                ) : result.commits.map((c) => (
                  <div className="cmp-commit" key={c.sha}>
                    <span className="cmp-commit__subject ellipsis" title={c.subject}>{c.subject}</span>
                    <span className="sha">{c.shortSha}</span>
                    <span className="cmp-commit__author ellipsis" title={c.author.name + (c.author.email ? ' <' + c.author.email + '>' : '')}>{c.author.name}</span>
                    <span className="cmp-commit__date" title={fmtDate(c.date)}>{fmtDate(c.date, false)}</span>
                  </div>
                ))}
              </div>
            )}

            {files.length === 0 ? (
              <div className="cmp-empty">没有差异。</div>
            ) : (
              <div className="cmp-body">
                <div className="cmp-files" role="list" aria-label="变更文件">
                  {files.map((f) => {
                    const active = selPath === f.path;
                    return (
                      <button
                        key={f.path}
                        type="button"
                        role="listitem"
                        className={'cmp-file' + (active ? ' is-active' : '')}
                        onClick={() => setSelPath(f.path)}
                        title={f.oldPath ? f.oldPath + ' → ' + f.path : f.path}
                      >
                        <span className="cmp-file__top">
                          <span className={'cmp-st cmp-st--' + f.status}>{statusLabel(f.status)}</span>
                          {f.binary && f.status !== 'binary' && <span className="cmp-st cmp-st--binary">二进制</span>}
                          <span className="cmp-file__path mono">{f.path}</span>
                        </span>
                        <span className="cmp-file__bottom">
                          {f.oldPath && <span className="cmp-file__old mono" title={'原路径 ' + f.oldPath}>{f.oldPath} →</span>}
                          <span className="cmp-file__stat">
                            <span className="stat-add">+{f.additions}</span>
                            <span className="stat-del">-{f.deletions}</span>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="cmp-diff">
                  {!selEntry ? (
                    <div className="cmp-diff-empty">
                      <EmptyState icon={<FileText size={20} />} title="选择文件查看差异" />
                    </div>
                  ) : (
                    <>
                      <div className="cmp-filehead">
                        <span className={'cmp-st cmp-st--' + selEntry.status}>{statusLabel(selEntry.status)}</span>
                        <span className="cmp-filehead__path mono" title={selEntry.oldPath ? selEntry.oldPath + ' → ' + selEntry.path : selEntry.path}>
                          {selEntry.oldPath ? selEntry.oldPath + ' → ' : ''}{selEntry.path}
                        </span>
                        <span className="spacer" />
                        {selEntry.binary && <span className="badge badge--purple">二进制</span>}
                        <span className="stat-add">+{selEntry.additions}</span>
                        <span className="stat-del">-{selEntry.deletions}</span>
                      </div>
                      <div className="cmp-diff__body">
                        {fileLoading ? (
                          <div className="cmp-state"><Spinner /> 读取文件差异…</div>
                        ) : fileError ? (
                          <div className="cmp-filemsg">
                            <ErrorNextSteps error={fileError} repo={repo} compact onRetry={() => setFileNonce((n) => n + 1)} />
                          </div>
                        ) : fileData ? (
                          <DiffView
                            unified={fileData.unified}
                            binary={fileData.binary}
                            image={{
                              repo,
                              oldSha: selEntry.status === 'added' ? null : oldSideSha,
                              newSha: result.head.sha,
                              path: fileData.path || selEntry.path,
                              oldPath: fileData.oldPath ?? selEntry.oldPath ?? null,
                              binary: fileData.binary,
                              deleted: selEntry.status === 'deleted',
                            }}
                          />
                        ) : (
                          <div className="cmp-state"><Spinner /> 读取文件差异…</div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

export default ComparePanel;
