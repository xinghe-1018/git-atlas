import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, FileWarning, Play, RefreshCw, RotateCcw, Save, SkipForward, SquarePen, X, Columns3, FileCode2,
} from 'lucide-react';
import type { ConflictFile, ConflictFileContent, OperationState } from '@shared/types';
import { api, errorText, errorDetail } from '../api';
import type { ViewProps } from '../view-types';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { EmptyState, Spinner } from '../components/ui';
import { fileBase, fileDir } from '../lib/format';
import { clearConflictDraft, loadConflictDraft, pruneConflictDrafts, saveConflictDraft } from '../lib/drafts';

function opLabel(op: OperationState): string {
  const base = op.type.charAt(0).toUpperCase() + op.type.slice(1);
  const extra = op.type === 'rebase' && op.step && op.total ? `（第 ${op.step} / ${op.total} 步）` : '';
  return `${base} 进行中${extra}`;
}

export default function ConflictsView({ repo, revision, refresh }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [files, setFiles] = useState<ConflictFile[] | null>(null);
  const [operation, setOperation] = useState<OperationState | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState<ConflictFileContent | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [tab, setTab] = useState<'three' | 'edit'>('three');
  const [editorValue, setEditorValue] = useState('');
  const [editorDirty, setEditorDirty] = useState(false);
  const dirtyRef = useRef(false);
  const editorPathRef = useRef<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'info' | 'error' | 'ok'; title: string; text?: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.listConflicts(repo);
      setFiles(res.files);
      setOperation(res.operation);
      pruneConflictDrafts(repo, res.files.map((f) => f.path));
      setSelectedPath((prev) => {
        if (prev && res.files.some((f) => f.path === prev)) return prev;
        return res.files.length > 0 ? res.files[0].path : null;
      });
    } catch (e) {
      toast.error('读取冲突列表失败', errorDetail(e) || errorText(e));
      setFiles([]);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [repo, revision]);

  const setDirty = (value: boolean) => {
    dirtyRef.current = value;
    setEditorDirty(value);
  };

  useEffect(() => {
    if (!selectedPath) {
      editorPathRef.current = null;
      setContent(null);
      setEditorValue('');
      dirtyRef.current = false;
      setEditorDirty(false);
      setContentLoading(false);
      return;
    }
    let cancelled = false;
    const pathChanged = editorPathRef.current !== selectedPath;
    editorPathRef.current = selectedPath;
    if (pathChanged) {
      setContentLoading(true);
      setContent(null);
      setEditorValue('');
      dirtyRef.current = false;
      setEditorDirty(false);
    }
    api.conflictFile(repo, selectedPath)
      .then((c) => {
        if (cancelled) return;
        setContent(c);
        const baseText = c.worktree ?? '';
        // 同一路径的 revision/轮询刷新不覆盖手动编辑；只有未编辑或切换文件时才同步/恢复草稿。
        if (pathChanged || !dirtyRef.current) {
          const draft = loadConflictDraft(repo, selectedPath);
          if (draft !== null && draft !== baseText) {
            setEditorValue(draft);
            dirtyRef.current = true;
            setEditorDirty(true);
          } else {
            setEditorValue(baseText);
            dirtyRef.current = false;
            setEditorDirty(false);
            if (draft !== null) clearConflictDraft(repo, selectedPath);
          }
        }
      })
      .catch((e) => { if (!cancelled) toast.error('读取冲突文件失败', errorDetail(e) || errorText(e)); })
      .finally(() => { if (!cancelled) setContentLoading(false); });
    return () => { cancelled = true; };
  }, [repo, selectedPath, revision, toast]);

  const current = useMemo(() => (files || []).find((f) => f.path === selectedPath) || null, [files, selectedPath]);

  const reloadAll = async () => {
    refresh();
    await load();
  };

  const resolve = async (strategy: 'ours' | 'theirs' | 'both' | 'content', label: string) => {
    if (!current || busy) return;
    const targetPath = current.path;
    if (strategy === 'ours' || strategy === 'theirs' || strategy === 'both') {
      const desc = strategy === 'ours'
        ? '将采用当前分支（ours）的版本覆盖工作区文件，并执行 git add 标记为已解决。另一方（theirs）在该文件中的更改会被丢弃。'
        : strategy === 'theirs'
          ? '将采用合入分支（theirs）的版本覆盖工作区文件，并执行 git add 标记为已解决。当前分支在该文件中的更改会被丢弃。'
          : '将保留双方内容：ours 在前、theirs 在后（用换行拼接），并执行 git add 标记为已解决。合并后的文本不会自动去重，请检查结果。';
      const dirtyWarning = dirtyRef.current ? '\n\n编辑器里还有未保存的修改，继续将丢弃这些修改。' : '';
      const ok = await confirm({ title: `采用「${label}」解决冲突`, message: desc + dirtyWarning, confirmLabel: '确认解决', danger: strategy !== 'both' });
      if (!ok) return;
    }
    setBusy(strategy);
    try {
      const res = await api.resolveConflict(repo, {
        path: targetPath,
        strategy,
        content: strategy === 'content' ? editorValue : undefined,
      });
      if (res.conflicted) {
        setBanner({ kind: 'error', title: '该文件仍然存在冲突标记', text: res.message || res.output || '请检查文件内容后重试。' });
        toast.error('仍有冲突未解决', res.message || undefined);
      } else {
        setBanner(null);
        toast.success('已解决冲突：' + targetPath, strategy === 'content' ? '已写入自定义内容并暂存' : `采用${label}并已暂存`);
        setTab('three');
        clearConflictDraft(repo, targetPath);
        setDirty(false);
      }
      await reloadAll();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setBanner({ kind: 'error', title: '解决冲突失败', text: msg });
      toast.error('解决冲突失败', msg);
    } finally {
      setBusy(null);
    }
  };

  const markResolved = async () => {
    if (!current || busy) return;
    const targetPath = current.path;
    setBusy('mark');
    try {
      const res = await api.markResolved(repo, targetPath);
      toast.success('已标记为已解决（git add）：' + targetPath, res.message || undefined);
      setBanner(null);
      clearConflictDraft(repo, targetPath);
      setDirty(false);
      await reloadAll();
    } catch (e) {
      toast.error('标记已解决失败', errorDetail(e) || errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const runOp = async (action: 'continue' | 'abort' | 'skip') => {
    if (busy) return;
    const label = action === 'continue' ? '继续' : action === 'abort' ? '中止' : '跳过';
    const desc = action === 'continue'
      ? '所有冲突都解决并暂存后，继续执行尚未完成的 Git 操作（merge / rebase / cherry-pick / revert）。'
      : action === 'abort'
        ? '中止当前操作并尽量恢复到操作前的状态（git <op> --abort）。已做的冲突解决改动可能保留或丢失，取决于具体操作。'
        : '跳过当前提交（rebase / cherry-pick / revert 的 --skip）。';
    const ok = await confirm({ title: `${label}当前操作`, message: desc, confirmLabel: label, danger: action === 'abort' });
    if (!ok) return;
    setBusy('op-' + action);
    try {
      const res = action === 'continue' ? await api.opContinue(repo) : action === 'abort' ? await api.opAbort(repo) : await api.opSkip(repo);
      if (action === 'continue' && res.conflicted) {
        setBanner({ kind: 'error', title: '仍有冲突需要解决', text: res.message || res.output || '请解决剩余冲突并暂存后再继续。' });
        toast.info('仍有冲突需要解决', res.message || undefined);
      } else {
        setBanner(res.ok ? { kind: 'ok', title: `已${label}当前操作`, text: res.message || undefined } : { kind: 'error', title: `${label}失败`, text: res.message || res.output });
        toast.success(`已${label}当前操作`, res.message || undefined);
      }
      await reloadAll();
    } catch (e) {
      const msg = errorDetail(e) || errorText(e);
      setBanner({ kind: 'error', title: `${label}失败`, text: msg });
      toast.error(`${label}失败`, msg);
    } finally {
      setBusy(null);
    }
  };

  const list = files ?? [];
  const opType = operation?.type || '';
  const canSkip = opType === 'rebase' || opType === 'cherry-pick' || opType === 'revert';
  const unresolved = list.length;

  return (
    <div className="view-stack">
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn--sm" onClick={() => { void load(); }}><RefreshCw size={13} /> 刷新</button>
      </div>

      {operation ? (
        <div className={'card op-banner panel-enter' + (unresolved > 0 ? ' op-banner--conflict' : ' op-banner--ready')}>
          <div className="op-banner__main">
            <div className="op-banner__icon"><span className="icon-swap" key={unresolved > 0 ? 'warn' : 'ok'}>{unresolved > 0 ? <AlertTriangle size={18} /> : <CheckCircle2 size={18} />}</span></div>
            <div>
              <div className="op-banner__title">{opLabel(operation)}{unresolved > 0 ? ` · ${unresolved} 个文件待解决` : ' · 没有未解决的冲突'}</div>
            </div>
          </div>
          <div className="op-banner__actions">
            <button type="button" className="btn btn--primary btn--sm" disabled={busy !== null || unresolved > 0} onClick={() => void runOp('continue')} title={unresolved > 0 ? '还有未解决的冲突文件' : '继续当前操作'}>
              {busy === 'op-continue' ? <Spinner size={13} /> : <Play size={13} />} 继续 {opType || '操作'}
            </button>
            {canSkip && (
              <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => void runOp('skip')} title="跳过当前提交 / 步骤">
                {busy === 'op-skip' ? <Spinner size={13} /> : <SkipForward size={13} />} 跳过
              </button>
            )}
            <button type="button" className="btn btn--sm btn--danger" disabled={busy !== null} onClick={() => void runOp('abort')} title="中止当前操作">
              {busy === 'op-abort' ? <Spinner size={13} /> : <RotateCcw size={13} />} 中止
            </button>
          </div>
        </div>
      ) : null}

      {banner && (
        <div key={banner.title + '|' + (banner.text || '')} className={'warn-box notice-enter' + (banner.kind === 'error' ? ' warn-box--red' : '')} role="status">
          {banner.kind === 'error' ? <AlertTriangle size={14} /> : banner.kind === 'ok' ? <CheckCircle2 size={14} /> : <FileWarning size={14} />}
          <div>
            <strong>{banner.title}</strong>
            {banner.text && <div className="small" style={{ marginTop: 2, whiteSpace: 'pre-wrap' }}>{banner.text}</div>}
          </div>
          <button type="button" className="icon-btn icon-btn--sm" style={{ marginLeft: 'auto' }} onClick={() => setBanner(null)} aria-label="关闭提示"><X size={13} /></button>
        </div>
      )}

      {loading && files === null ? (
        <div className="center-load"><Spinner /> 检查冲突状态…</div>
      ) : !operation && list.length === 0 ? (
        <div className="card">
          <EmptyState icon={<CheckCircle2 size={24} />} title="没有需要解决的冲突" />
        </div>
      ) : (
        <div className="conflict-layout">
          <aside className="conflict-side card">
            <div className="card__head">
              <div className="card__title"><FileWarning size={15} /> 冲突文件 <span className="badge badge--muted">{list.length}</span></div>
            </div>
            {list.length === 0 ? (
              <div className="muted small" style={{ padding: '12px 14px' }}>没有冲突文件了。</div>
            ) : (
              <div className="file-list panel-enter">
                {list.map((f) => (
                  <button type="button" key={f.path} className={'file-item conflict-file-item' + (selectedPath === f.path ? ' is-selected' : '')}
                    onClick={() => setSelectedPath(f.path)} title={f.path}>
                    <span className="file-item__icon"><FileWarning size={14} /></span>
                    <span className="file-item__main">
                      <span className="file-item__name">{fileBase(f.path)}</span>
                      {fileDir(f.path) && <span className="file-item__dir">{fileDir(f.path)}</span>}
                    </span>
                    <span className="status-code status-code--u" title="未合并/冲突">U</span>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <section className="conflict-editor">
            {!current ? (
              <div className="card">
                <EmptyState icon={<CheckCircle2 size={24} />} title={list.length === 0 && operation ? '所有冲突已解决' : '选择一个冲突文件'} />
              </div>
            ) : (
              <>
                <div className="card">
                  <div className="card__head" style={{ alignItems: 'center' }}>
                    <div className="card__title" style={{ minWidth: 0 }}><FileCode2 size={15} /> <span className="mono" style={{ fontSize: 12.5 }}>{current.path}</span></div>
                    <div className="pill-tabs" role="tablist" aria-label="冲突视图">
                      <button type="button" role="tab" aria-selected={tab === 'three'} className={'pill-tab' + (tab === 'three' ? ' is-active' : '')} onClick={() => setTab('three')}><Columns3 size={13} /> 三方对照</button>
                      <button type="button" role="tab" aria-selected={tab === 'edit'} className={'pill-tab' + (tab === 'edit' ? ' is-active' : '')} onClick={() => setTab('edit')}><SquarePen size={13} /> 编辑合并结果{editorDirty ? ' ·' : ''}</button>
                    </div>
                  </div>
                  <div style={{ padding: '12px 14px' }}>
                    <div className="conflict-strategies">
                      <button type="button" className="btn btn--sm btn--accent-outline" disabled={busy !== null || !content?.hasOurs} onClick={() => void resolve('ours', '我方（ours）')} title="git checkout --ours -- <path> && git add（当前分支版本）">
                        {busy === 'ours' ? <Spinner size={13} /> : <Check size={13} />} 采用我方（ours）
                      </button>
                      <button type="button" className="btn btn--sm btn--blue-outline" disabled={busy !== null || !content?.hasTheirs} onClick={() => void resolve('theirs', '对方（theirs）')} title="git checkout --theirs -- <path> && git add（合入分支版本）">
                        {busy === 'theirs' ? <Spinner size={13} /> : <Check size={13} />} 采用对方（theirs）
                      </button>
                      <button type="button" className="btn btn--sm" disabled={busy !== null || content?.binary || (!content?.hasOurs && !content?.hasTheirs)} onClick={() => void resolve('both', '双方内容')} title="把 ours 与 theirs 的文本按顺序拼接后写回并 git add">
                        {busy === 'both' ? <Spinner size={13} /> : <LayersIcon />} 保留双方（ours + theirs）
                      </button>
                      <span className="spacer" />
                      <button type="button" className="btn btn--sm btn--primary" disabled={busy !== null} onClick={() => void markResolved()} title="git add <path>：标记为已解决（保留当前工作区文件内容）">
                        {busy === 'mark' ? <Spinner size={13} /> : <CheckCircle2 size={13} />} 标记已解决（git add）
                      </button>
                    </div>
                    {content && (content.binary || !content.hasOurs || !content.hasTheirs) && (
                      <div className="info-box" style={{ marginTop: 10 }}>
                        {content.binary
                          ? '这是二进制文件冲突，无法在文本编辑器中合并。请直接选择「采用我方」或「采用对方」，或覆盖文件后点击「标记已解决」。'
                          : !content.hasOurs
                            ? '当前分支（ours）中没有这个文件（可能被重命名或删除），只能采用对方版本、或以自定义内容解决。'
                            : !content.hasTheirs
                              ? '对方（theirs）没有这个文件（可能被重命名或删除），只能采用我方版本、或以自定义内容解决。'
                              : ''}
                      </div>
                    )}
                  </div>
                </div>

                {contentLoading ? (
                  <div className="card"><div className="center-load"><Spinner /> 读取三方内容…</div></div>
                ) : !content ? (
                  <div className="card"><div className="diff-empty">无法读取冲突文件内容。</div></div>
                ) : tab === 'three' ? (
                  content.binary ? (
                    <div key={current.path + ':binary'} className="card panel-enter">
                      <EmptyState icon={<FileWarning size={24} />} title="二进制文件冲突" />
                    </div>
                  ) : (
                    <div key={current.path + ':three'} className="card panel-enter" style={{ padding: 14 }}>
                      <div className="three-pane">
                        <div className="three-pane__col three-pane__col--base">
                          <div className="three-pane__head"><span className="dot dot--gray" /> 共同祖先（base）</div>
                          {content.base === null ? <div className="three-pane__empty">{content.hasBase ? '（base 内容不可读）' : '该文件在共同祖先中不存在（双方新增）'}</div> : <pre className="three-pane__body">{content.base || ' '}</pre>}
                        </div>
                        <div className="three-pane__col three-pane__col--ours">
                          <div className="three-pane__head"><span className="dot dot--green" /> 我方（ours） · 当前分支</div>
                          {content.ours === null ? <div className="three-pane__empty">{content.hasOurs ? '（ours 内容不可读）' : '该文件在当前分支中不存在（被删除）'}</div> : <pre className="three-pane__body">{content.ours || ' '}</pre>}
                        </div>
                        <div className="three-pane__col three-pane__col--theirs">
                          <div className="three-pane__head"><span className="dot dot--blue" /> 对方（theirs） · 合入分支</div>
                          {content.theirs === null ? <div className="three-pane__empty">{content.hasTheirs ? '（theirs 内容不可读）' : '该文件在合入分支中不存在（被删除）'}</div> : <pre className="three-pane__body">{content.theirs || ' '}</pre>}
                        </div>
                      </div>
                    </div>
                  )
                ) : (
                  <div key={current.path + ':edit'} className="card panel-enter">
                    <div className="card__head">
                      <div className="card__title"><SquarePen size={15} /> 编辑合并结果</div>
                    </div>
                    <div style={{ padding: '0 14px 12px' }}>
                      <textarea className="conflict-editor__textarea" spellCheck={false} value={editorValue} aria-label="合并结果编辑器"
                        onChange={(e) => {
                          const value = e.target.value;
                          setEditorValue(value);
                          const dirty = value !== (content?.worktree ?? '');
                          setDirty(dirty);
                          if (selectedPath) {
                            if (dirty) saveConflictDraft(repo, selectedPath, value);
                            else clearConflictDraft(repo, selectedPath);
                          }
                        }} rows={18} placeholder="文件内容…" />
                      <div className="row" style={{ marginTop: 10, gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <button type="button" className="btn btn--primary btn--sm" disabled={busy !== null} onClick={() => void resolve('content', '自定义内容')} title="写回文件并执行 git add">
                          {busy === 'content' ? <Spinner size={13} /> : <Save size={13} />} 保存为自定义解决
                        </button>
                        <button type="button" className="btn btn--sm" disabled={busy !== null || !editorDirty} onClick={() => { setEditorValue(content.worktree ?? ''); setDirty(false); if (selectedPath) clearConflictDraft(repo, selectedPath); }} title="放弃编辑器中的修改，恢复为工作区当前文件内容">
                          <RotateCcw size={13} /> 还原编辑
                        </button>
                        {editorDirty && <span className="muted small"><AlertTriangle size={12} /> 有未保存的编辑</span>}
                        <span className="spacer" />
                        <button type="button" className="btn btn--sm" disabled={busy !== null} onClick={() => setTab('three')}><Columns3 size={13} /> 查看三方对照</button>
                      </div>
                      {content.worktree === null && (
                        <div className="info-box" style={{ marginTop: 10 }}>工作区中当前不存在该文件（可能被删除）。直接保存会把编辑器中的内容写回并暂存。</div>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function LayersIcon() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 2 9 5-9 5-9-5 9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 17 9 5 9-5" /></svg>;
}
