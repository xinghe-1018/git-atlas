import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle, Archive, ArrowDown, ArrowUp, CheckCircle2, ChevronRight, ExternalLink, FilePlus, FileText,
  FolderOpen, GitBranch, GitCommitHorizontal, History, Minus, Pencil, Plus, RefreshCw, RotateCcw, Trash2,
} from 'lucide-react';
import type { FileStatus, DiffResult } from '@shared/types';
import { api, errorText, errorDetail, type FileReadResult, type SigningInfo } from '../api';
import type { ViewProps } from '../view-types';
import { DiffView } from '../components/DiffView';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { Modal } from '../components/Modal';
import { FileEditorModal } from '../components/FileEditorModal';
import { FileHistoryModal } from '../components/FileHistory';
import { ErrorNextSteps } from '../components/ErrorNextSteps';
import { Collapse, EmptyState, Spinner } from '../components/ui';
import { fileBase, fileDir, statusLabel, fmtDuration } from '../lib/format';
import { clearCommitDraft, loadCommitDraft, saveCommitDraft } from '../lib/drafts';
import { openSettings } from '../lib/settings';

type WorkingOp = {
  kind: 'stage' | 'unstage' | 'discard' | 'stage-all' | 'unstage-all' | 'stage-lines' | 'restore' | 'discard-all' | 'hunk' | 'commit';
  path?: string;
  hunk?: number;
};

function StatusCode({ code }: { code: string }) {
  const cls = code === '?' ? 'Q' : code;
  return <span className={'status-code status-code--' + cls} title={statusLabel(code)}>{code === '?' ? '?' : code}</span>;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export default function WorkingView({ repo, info, status, revision, refresh, navigate }: ViewProps) {
  const toast = useToast();
  const confirm = useConfirm();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diffStaged, setDiffStaged] = useState(false);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [op, setOp] = useState<WorkingOp | null>(null);
  const opRef = useRef<WorkingOp | null>(null);
  const [message, setMessageState] = useState(() => loadCommitDraft(repo, info.branch));
  const draftScopeRef = useRef(repo + '\0' + (info.branch || ''));
  const [amend, setAmend] = useState(false);
  const [signoff, setSignoff] = useState(false);
  const [allowEmpty, setAllowEmpty] = useState(false);
  const [noVerify, setNoVerify] = useState(false);
  const [sign, setSign] = useState(true);
  const signTouchedRef = useRef(false);
  const [signing, setSigning] = useState<SigningInfo | null>(null);
  const [commitError, setCommitError] = useState<unknown>(null);
  const diffKeyRef = useRef<string | null>(null);

  // 暂存箱弹窗
  const [stashOpen, setStashOpen] = useState(false);
  const [stashMessage, setStashMessage] = useState('');
  const [stashUntracked, setStashUntracked] = useState(true);
  const [stashing, setStashing] = useState(false);
  const [stashError, setStashError] = useState<string | null>(null);

  // 未跟踪文件内容预览
  const [preview, setPreview] = useState<FileReadResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState(0);

  // 文件编辑 / 新建 / 历史弹窗
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorPath, setEditorPath] = useState<string | null>(null);
  const [historyPath, setHistoryPath] = useState<string | null>(null);

  const opBusy = op !== null;
  const committing = op?.kind === 'commit';
  const hunkBusy = op?.kind === 'hunk' || op?.kind === 'stage-lines' ? (op.hunk ?? null) : null;
  const rowBusy = op && op.kind !== 'commit' && op.kind !== 'hunk' && op.kind !== 'stage-lines' && op.kind !== 'discard-all' ? (op.path ?? null) : null;

  // 提交说明草稿按项目 + 分支保存；切分支载入各自草稿，避免旧分支文案残留。
  useEffect(() => {
    const scope = repo + '\0' + (info.branch || '');
    if (draftScopeRef.current === scope) return;
    draftScopeRef.current = scope;
    setMessageState(loadCommitDraft(repo, info.branch));
  }, [repo, info.branch]);

  useEffect(() => {
    setCommitError(null);
    signTouchedRef.current = false;
    setSign(true);
  }, [repo]);

  // 仓库设置：读取签名配置（失败忽略，不展示签名选项）。
  useEffect(() => {
    let cancelled = false;
    api.signing(repo)
      .then((s) => {
        if (cancelled) return;
        setSigning(s);
        if (!signTouchedRef.current) setSign(s.configured && s.enabled);
      })
      .catch(() => { if (!cancelled) setSigning(null); });
    return () => { cancelled = true; };
  }, [repo, revision]);

  const setMessage = (value: string) => {
    setMessageState(value);
    if (value) saveCommitDraft(repo, info.branch, value);
    else clearCommitDraft(repo, info.branch);
  };

  const files = status?.files ?? [];
  const statusLoading = !status;
  const dirty = files.length > 0;
  const identityMissing = !info.user.name || !info.user.email;
  const repoEmpty = info.isEmpty || !info.lastCommit;

  // 选中项由数据推导：未选或所选文件已不在列表时，自动落到第一个仅暂存的文件（否则第一个文件）。
  const selectedFile = useMemo(() => {
    if (selectedPath) {
      const f = files.find((x) => x.path === selectedPath);
      if (f) return f;
    }
    if (files.length === 0) return null;
    return files.find((f) => f.staged && !f.unstaged) || files[0];
  }, [files, selectedPath]);
  const activePath = selectedFile?.path ?? null;
  const previewUntracked = !!selectedFile && selectedFile.untracked && !selectedFile.conflicted;

  // Keep the staged/unstaged view toggle valid for the selected file.
  useEffect(() => {
    if (!selectedFile) return;
    if (diffStaged && !selectedFile.staged) setDiffStaged(false);
    else if (!diffStaged && !selectedFile.unstaged && !selectedFile.untracked && selectedFile.staged) setDiffStaged(true);
  }, [selectedFile, diffStaged]);

  useEffect(() => {
    if (!activePath || !status) { setDiff(null); return; }
    const s = status.files.find((f) => f.path === activePath);
    if (!s) { setDiff(null); return; }
    // 未跟踪文件单独走只读内容预览。
    if (s.untracked && !s.conflicted) { setDiff(null); setDiffLoading(false); return; }
    // Clear the previous file's diff only when the selection (file + staged view) changes,
    // so hunk staging / refreshes update the diff in place instead of flashing a spinner.
    const key = activePath + '|' + (diffStaged ? 'staged' : 'work');
    if (diffKeyRef.current !== key) {
      diffKeyRef.current = key;
      setDiff(null);
    }
    let cancelled = false;
    setDiffLoading(true);
    api.worktreeDiff(repo, activePath, diffStaged)
      .then((d) => { if (!cancelled) setDiff(d); })
      .catch((e) => { if (!cancelled) { setDiff(null); toast.error('读取差异失败', errorDetail(e) || errorText(e)); } })
      .finally(() => { if (!cancelled) setDiffLoading(false); });
    return () => { cancelled = true; };
  }, [repo, activePath, diffStaged, status, revision, toast]);

  // 未跟踪文件：读取只读内容（上限 512KB，二进制由服务端标记）。
  useEffect(() => {
    if (!activePath || !previewUntracked) {
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    api.readFile(repo, activePath)
      .then((r) => { if (!cancelled) setPreview(r); })
      .catch((e) => { if (!cancelled) { setPreview(null); setPreviewError(errorDetail(e) || errorText(e)); } })
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [repo, activePath, previewUntracked, previewKey, revision]);

  const groups = useMemo(() => {
    const conflicted = files.filter((f) => f.conflicted);
    const staged = files.filter((f) => f.staged && !f.conflicted);
    const changes = files.filter((f) => f.unstaged && !f.untracked && !f.conflicted);
    const untracked = files.filter((f) => f.untracked && !f.conflicted);
    return { conflicted, staged, changes, untracked };
  }, [files]);

  const selectFile = (f: FileStatus) => {
    setSelectedPath(f.path);
    setDiffStaged(f.staged && !f.unstaged && !f.untracked);
  };

  // 所有写操作共用一个进行中状态：任意暂存/取消/放弃/块操作/提交未完成时，其余写操作一律禁用并串行。
  const run = async (next: WorkingOp, fn: () => Promise<unknown>, okMsg: string, failMsg: string, onSuccess?: () => void) => {
    if (opRef.current) return;
    opRef.current = next;
    setOp(next);
    try {
      await fn();
      if (okMsg) toast.success(okMsg);
      onSuccess?.();
      refresh();
    } catch (e) {
      toast.error(failMsg, errorDetail(e) || errorText(e));
    } finally {
      opRef.current = null;
      setOp(null);
    }
  };

  // 可撤销操作：成功后 toast 带「撤销」→ 连续一次 undoLast 再刷新。
  const runUndoable = async (next: WorkingOp, fn: () => Promise<unknown>, okMsg: string, failMsg: string) => {
    if (opRef.current) return;
    opRef.current = next;
    setOp(next);
    try {
      await fn();
      refresh();
      toast.success(okMsg, undefined, {
        label: '撤销',
        onClick: async () => {
          try {
            await api.undoLast(repo);
            refresh();
          } catch (e) {
            toast.error('撤销失败', errorDetail(e) || errorText(e));
          }
        },
      });
    } catch (e) {
      toast.error(failMsg, errorDetail(e) || errorText(e));
    } finally {
      opRef.current = null;
      setOp(null);
    }
  };

  const stageOne = (f: FileStatus) => run({ kind: 'stage', path: f.path }, () => api.stage(repo, [f.path]), '已暂存 ' + fileBase(f.path), '暂存失败');
  const unstageOne = (f: FileStatus) => run({ kind: 'unstage', path: f.path }, () => api.unstage(repo, [f.path]), '已取消暂存 ' + fileBase(f.path), '取消暂存失败');

  const stageAll = (list: FileStatus[]) =>
    run({ kind: 'stage-all' }, () => api.stage(repo, list.map((f) => f.path)), '已暂存 ' + list.length + ' 个文件', '批量暂存失败');
  const unstageAll = (list: FileStatus[]) =>
    run({ kind: 'unstage-all' }, () => api.unstage(repo, list.map((f) => f.path)), '已取消暂存 ' + list.length + ' 个文件', '批量取消暂存失败');

  const discardOne = async (f: FileStatus) => {
    if (opRef.current) return;
    const ok = await confirm({
      title: f.untracked ? '删除未跟踪文件' : '放弃更改',
      message: f.untracked
        ? '将永久删除未跟踪文件：' + f.path + '\n此操作不可撤销。'
        : '将丢弃对 ' + f.path + ' 的所有未暂存更改（包含已暂存的部分，恢复到 HEAD）。此操作不可撤销。',
      confirmLabel: f.untracked ? '删除文件' : '放弃更改',
      danger: true,
    });
    if (!ok) return;
    await run({ kind: 'discard', path: f.path }, () => api.discard(repo, [f.path]), f.untracked ? '已删除 ' + fileBase(f.path) : '已放弃 ' + fileBase(f.path) + ' 的更改', '放弃更改失败');
  };

  // 丢弃全部：后端 discardPaths 已支持未跟踪文件（git clean -fd），一次调用即可覆盖全部；undoLast 一次恢复。
  const discardAll = async () => {
    if (opRef.current || files.length === 0) return;
    const paths = files.map((f) => f.path);
    const shown = paths.slice(0, 8);
    const rest = paths.length - shown.length;
    const conflictCount = groups.conflicted.length;
    const messageNode: ReactNode = (
      <div className="wb-confirm-list">
        <div>将丢弃 {paths.length} 个文件的未保存更改：</div>
        <ul className="wb-confirm-files">
          {shown.map((p) => <li key={p} className="mono">{p}</li>)}
        </ul>
        {rest > 0 && <div>…以及其余 {rest} 个文件</div>}
        <div className="muted">此操作可撤销。</div>
      </div>
    );
    const ok = await confirm({
      title: '丢弃全部更改？',
      message: messageNode,
      confirmLabel: '丢弃全部',
      danger: true,
    });
    if (!ok) return;
    if (conflictCount > 0) {
      toast.info('有冲突文件需要先处理', '请前往冲突页解决冲突后再丢弃全部更改。', {
        label: '去冲突页',
        onClick: () => { navigate('conflicts'); },
      });
      return;
    }
    await runUndoable(
      { kind: 'discard-all' },
      () => api.discard(repo, paths),
      '已丢弃全部更改',
      '丢弃全部更改失败',
    );
  };

  const openStash = () => {
    if (opRef.current || files.length === 0) return;
    setStashMessage('');
    setStashUntracked(true);
    setStashError(null);
    setStashOpen(true);
  };

  const doStash = async () => {
    if (stashing) return;
    setStashing(true);
    setStashError(null);
    try {
      await api.stashPush(repo, { message: stashMessage.trim() || undefined, includeUntracked: stashUntracked });
      setStashOpen(false);
      refresh();
      toast.success('改动已放进暂存箱', undefined, {
        label: '撤销',
        onClick: async () => {
          try {
            await api.undoLast(repo);
            refresh();
          } catch (e) {
            toast.error('撤销失败', errorDetail(e) || errorText(e));
          }
        },
      });
    } catch (e) {
      setStashError(errorDetail(e) || errorText(e));
    } finally {
      setStashing(false);
    }
  };

  const restoreSelected = async () => {
    if (!selectedFile || selectedFile.untracked || selectedFile.conflicted || !selectedFile.unstaged || opRef.current) return;
    const ok = await confirm({
      title: '恢复此文件到当前版本？',
      message: '当前改动会被这个版本覆盖（可撤销）。',
      confirmLabel: '恢复此文件',
      danger: true,
    });
    if (!ok) return;
    await runUndoable(
      { kind: 'restore', path: selectedFile.path },
      () => api.restoreFile(repo, selectedFile.path, 'HEAD', true),
      '已恢复到当前版本',
      '恢复文件失败',
    );
  };

  const handleStageHunk = async (hunkIndex: number) => {
    if (!activePath || !selectedFile || selectedFile.conflicted || opRef.current) return;
    await run(
      { kind: 'hunk', path: activePath, hunk: hunkIndex },
      () => api.stageHunk(repo, activePath, hunkIndex, diffStaged),
      diffStaged ? '已取消暂存该块' : '已暂存该块',
      '操作该块失败',
    );
  };

  const handleStageLines = async (hunkIndex: number, rawIndices: number[], staged: boolean) => {
    if (!activePath || !selectedFile || selectedFile.conflicted || opRef.current) return;
    await run(
      { kind: 'stage-lines', path: activePath, hunk: hunkIndex },
      () => api.stageLines(repo, activePath, hunkIndex, rawIndices, staged),
      staged ? '已取消暂存所选行' : '已暂存所选行',
      '操作所选行失败',
    );
  };

  const openEditor = (path: string | null) => {
    setEditorPath(path);
    setEditorOpen(true);
  };

  const openExternal = async (target: 'explorer' | 'editor', path?: string) => {
    try {
      await api.openExternal(repo, path, target);
    } catch (e) {
      toast.error('打开失败', errorDetail(e) || errorText(e));
    }
  };

  const doCommit = async () => {
    if (!message.trim() || opRef.current) return;
    if (identityMissing) {
      toast.info('还没有设置姓名和邮箱', '先设置姓名和邮箱才能提交。', {
        label: '设置姓名邮箱',
        onClick: () => { openSettings('identity'); },
      });
      return;
    }
    setCommitError(null);
    const t0 = performance.now();
    await run({ kind: 'commit' }, async () => {
      try {
        const res = await api.commit(repo, {
          message, amend, signoff, allowEmpty, noVerify,
          sign: signing?.configured && signing.enabled ? sign : undefined,
        });
        const ms = Math.round(performance.now() - t0);
        toast.success('提交成功 · ' + res.sha.slice(0, 7), res.subject + '（' + fmtDuration(ms) + '）');
        setMessage('');
        setAmend(false);
        setAllowEmpty(false);
        setNoVerify(false);
      } catch (e) {
        setCommitError(e);
        throw e;
      }
    }, '', '提交失败');
  };

  const canWorkspaceTab = !!selectedFile && (selectedFile.unstaged || selectedFile.untracked || selectedFile.conflicted);
  const canStagedTab = !!selectedFile && selectedFile.staged && !selectedFile.conflicted;
  const canRestoreFile = !!selectedFile && !selectedFile.untracked && !selectedFile.conflicted && selectedFile.unstaged;
  const showSigning = !!signing && signing.configured && signing.enabled;
  const emptyActions = (
    <div className="wb-empty__actions">
      <button type="button" className="btn btn--primary btn--sm" onClick={() => openEditor(null)}>
        <FilePlus size={13} /> 新建文件
      </button>
      <button type="button" className="btn btn--sm" onClick={() => void openExternal('explorer')}>
        <FolderOpen size={13} /> 在资源管理器中显示
      </button>
      <button type="button" className="btn btn--sm" onClick={() => void openExternal('editor')}>
        <ExternalLink size={13} /> 用本机编辑器打开
      </button>
    </div>
  );

  return (
    <div className="working">
      <aside className="wt-side">
        <div className="wt-side__head">
          <div className="wt-branch-row">
            <span className="branch-chip" title={info.detached ? '游离 HEAD' : '当前分支'}>
              <GitBranch size={13} /><span>{info.detached ? 'HEAD (detached)' : (info.branch || '未出生分支')}</span>
            </span>
            {info.upstream && (
              <span className="sync-pill" title={'上游：' + info.upstream}>
                {info.ahead > 0 && <span>↑{info.ahead}</span>}
                {info.behind > 0 && <span>↓{info.behind}</span>}
                {info.ahead === 0 && info.behind === 0 && <span>与上游同步</span>}
              </span>
            )}
          </div>
          <div className="wt-stat-row">
            <span key={'s' + groups.staged.length} className="badge badge--green num-pop">已暂存 {groups.staged.length}</span>
            <span key={'m' + groups.changes.length} className="badge badge--amber num-pop">更改 {groups.changes.length}</span>
            <span key={'u' + groups.untracked.length} className="badge badge--blue num-pop">未跟踪 {groups.untracked.length}</span>
            {groups.conflicted.length > 0 && <span key={'c' + groups.conflicted.length} className="badge badge--red num-pop">冲突 {groups.conflicted.length}</span>}
            {statusLoading && <Spinner size={12} />}
          </div>
          <div className="wb-toolbar" role="toolbar" aria-label="工作区批量操作">
            <button type="button" className="btn btn--sm" disabled={!dirty || opBusy} onClick={openStash} title="把当前所有改动放进暂存箱（git stash）">
              <Archive size={12} /> 暂存
            </button>
            <button type="button" className="btn btn--sm wb-btn-danger" disabled={!dirty || opBusy} onClick={() => void discardAll()} title="丢弃所有未保存的更改（可撤销）">
              <Trash2 size={12} /> 丢弃全部
            </button>
          </div>
        </div>

        <div className="wt-files">
          {!statusLoading && (
            <div className="wb-files-head">
              <span className="wb-files-head__label">{dirty ? '更改' : '文件'}</span>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => openEditor(null)} title="新建文件">
                <FilePlus size={12} /> 新建文件
              </button>
            </div>
          )}
          {statusLoading && !status ? (
            <div className="center-load"><Spinner /> 读取工作区…</div>
          ) : files.length === 0 ? (
            <div className="wt-empty">
              <div className="wt-empty__icon">{repoEmpty ? <GitCommitHorizontal size={22} /> : <CheckCircle2 size={22} />}</div>
              <div style={{ color: 'var(--text)', fontWeight: 600 }}>{repoEmpty ? '这个仓库还是空的' : '工作区干净'}</div>
            </div>
          ) : (
            <>
              {groups.conflicted.length > 0 && (
                <div className="wt-group">
                  <div className="wt-group__title" style={{ color: 'var(--red)' }}>
                    <AlertTriangle size={12} /> 冲突文件 <span key={'c' + groups.conflicted.length} className="wt-group__count num-pop">{groups.conflicted.length}</span>
                  </div>
                  {groups.conflicted.map((f) => (
                    <FileRow key={'c-' + f.path} f={f} code={f.indexCode !== '.' ? f.indexCode : f.worktreeCode} active={activePath === f.path}
                      onSelect={() => selectFile(f)} onStage={null} onUnstage={null} onDiscard={null} conflictMode onResolve={() => navigate('conflicts')} />
                  ))}
                </div>
              )}
              {groups.staged.length > 0 && (
                <div className="wt-group">
                  <div className="wt-group__title">
                    <ArrowUp size={12} color="var(--accent-text)" /> 已暂存 <span key={'s' + groups.staged.length} className="wt-group__count num-pop">{groups.staged.length}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="btn btn--ghost btn--sm" disabled={opBusy} onClick={() => unstageAll(groups.staged)} title="取消暂存全部（git restore --staged）">
                      <Minus size={12} /> 全部取消
                    </button>
                  </div>
                  {groups.staged.map((f) => (
                    <FileRow key={'s-' + f.path} f={f} code={f.indexCode} active={activePath === f.path} rowBusy={rowBusy === f.path} actionsDisabled={opBusy} onSelect={() => selectFile(f)}
                      onStage={null} onUnstage={() => unstageOne(f)} onDiscard={f.unstaged ? () => discardOne(f) : null} />
                  ))}
                </div>
              )}
              {groups.changes.length > 0 && (
                <div className="wt-group">
                  <div className="wt-group__title">
                    <ArrowDown size={12} color="var(--amber)" /> 更改 <span key={'m' + groups.changes.length} className="wt-group__count num-pop">{groups.changes.length}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="btn btn--ghost btn--sm" disabled={opBusy} onClick={() => stageAll(groups.changes)} title="暂存全部更改（git add）">
                      <Plus size={12} /> 全部暂存
                    </button>
                  </div>
                  {groups.changes.map((f) => (
                    <FileRow key={'m-' + f.path} f={f} code={f.worktreeCode} active={activePath === f.path} rowBusy={rowBusy === f.path} actionsDisabled={opBusy} onSelect={() => selectFile(f)}
                      onStage={() => stageOne(f)} onUnstage={null} onDiscard={() => discardOne(f)} />
                  ))}
                </div>
              )}
              {groups.untracked.length > 0 && (
                <div className="wt-group">
                  <div className="wt-group__title">
                    <FileText size={12} color="var(--blue)" /> 未跟踪 <span key={'u' + groups.untracked.length} className="wt-group__count num-pop">{groups.untracked.length}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="btn btn--ghost btn--sm" disabled={opBusy} onClick={() => stageAll(groups.untracked)} title="暂存全部未跟踪文件（git add）">
                      <Plus size={12} /> 全部暂存
                    </button>
                  </div>
                  {groups.untracked.map((f) => (
                    <FileRow key={'u-' + f.path} f={f} code="?" active={activePath === f.path} rowBusy={rowBusy === f.path} actionsDisabled={opBusy} onSelect={() => selectFile(f)}
                      onStage={() => stageOne(f)} onUnstage={null} onDiscard={() => discardOne(f)} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="wt-commit">
          <div className="wt-commit__head">
            <GitCommitHorizontal size={14} /> 提交到 <span className="mono" style={{ color: 'var(--accent-text)' }}>{info.detached ? 'HEAD' : (info.branch || '新分支')}</span>
            {info.user.name && <span className="muted" style={{ marginLeft: 'auto', fontWeight: 400, fontSize: 11 }}>{info.user.name}</span>}
          </div>
          {identityMissing && (
            <div className="wb-identity-hint" role="status">
              <AlertTriangle size={13} />
              <span>还没有设置姓名和邮箱</span>
              <button type="button" className="btn btn--sm btn--primary" onClick={() => openSettings('identity')}>设置姓名邮箱</button>
            </div>
          )}
          <textarea
            className="textarea"
                placeholder={amend ? '修订上次提交的说明…' : '本次保存改了什么？'}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void doCommit(); } }}
            disabled={committing}
            aria-label="提交说明"
          />
          <div className="wt-commit__opts">
            <label className="check" title="修订上一次提交（git commit --amend）">
              <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} disabled={info.isEmpty || committing} /> 修订上次提交
            </label>
            <label className="check" title="添加 Signed-off-by 尾注">
              <input type="checkbox" checked={signoff} onChange={(e) => setSignoff(e.target.checked)} disabled={committing} /> Sign-off
            </label>
            <label className="check" title="允许不包含任何文件变更的空提交">
              <input type="checkbox" checked={allowEmpty} onChange={(e) => setAllowEmpty(e.target.checked)} disabled={committing} /> 允许空提交
            </label>
            <label className="check" title="绕过 pre-commit 与 commit-msg 钩子">
              <input type="checkbox" checked={noVerify} onChange={(e) => setNoVerify(e.target.checked)} disabled={committing} /> 跳过钩子
            </label>
            {showSigning && (
              <label className="check" title={'使用 -S 签名提交' + (signing?.key ? '（' + signing.key + '）' : '')}>
                <input type="checkbox" checked={sign} onChange={(e) => { signTouchedRef.current = true; setSign(e.target.checked); }} disabled={committing} /> 签名提交（-S）
              </label>
            )}
          </div>
          <Collapse open={amend}>
            <div className="warn-box" style={{ padding: '7px 9px', fontSize: 11.5 }}>
              <AlertTriangle size={13} /> <span>修订会重写当前 HEAD 提交的 SHA，已推送的提交请谨慎使用。</span>
            </div>
          </Collapse>
          {commitError != null && (
            <div className="wb-commit-error">
              <ErrorNextSteps
                error={commitError}
                repo={repo}
                compact
                onRetry={() => { void doCommit(); }}
                onDone={refresh}
                onNavigate={navigate}
              />
            </div>
          )}
          <div className="wt-commit__foot">
            <button className="btn btn--primary" onClick={() => void doCommit()} disabled={!message.trim() || opBusy}>
              {committing ? <Spinner size={13} /> : <GitCommitHorizontal size={14} />}
              {amend ? '修订提交' : '提交'}
            </button>
          </div>
        </div>
      </aside>

      <section className="wt-main">
        {selectedFile ? (
          <div className="wt-main__head">
            <StatusCode code={groups.conflicted.includes(selectedFile) ? 'U' : (selectedFile.staged && !selectedFile.unstaged ? selectedFile.indexCode : selectedFile.untracked ? '?' : selectedFile.worktreeCode)} />
            <div className="wt-main__file panel-enter" key={selectedFile.path}>
              <div className="wt-main__file-name" title={selectedFile.path}>{selectedFile.path}</div>
              <div className="wt-main__file-meta">
                {selectedFile.origPath && <span>来自 {selectedFile.origPath}</span>}
                {selectedFile.conflicted && <span style={{ color: 'var(--red)' }}>存在合并冲突</span>}
                {selectedFile.untracked && <span>未跟踪文件 · 只读预览</span>}
                {!selectedFile.conflicted && !selectedFile.untracked && <span>{diffStaged ? '已暂存（index vs HEAD）' : '工作区（工作区 vs index）'}</span>}
              </div>
            </div>
            <div className="wb-head-actions">
              {previewUntracked && (
                <>
                  <button type="button" className="btn btn--sm" onClick={() => openEditor(selectedFile.path)} title="编辑此文件">
                    <Pencil size={12} /> 编辑
                  </button>
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => void openExternal('explorer', selectedFile.path)} title="在资源管理器中显示此文件">
                    <FolderOpen size={12} /> 在资源管理器中显示
                  </button>
                </>
              )}
              {!selectedFile.untracked && !selectedFile.conflicted && (
                <>
                  {canRestoreFile && (
                    <button type="button" className="btn btn--sm" disabled={opBusy} onClick={() => void restoreSelected()} title={'恢复此文件到 HEAD（可撤销）'}>
                      <RotateCcw size={12} /> 恢复此文件
                    </button>
                  )}
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => setHistoryPath(selectedFile.path)} title="查看此文件的历史版本">
                    <History size={12} /> 历史
                  </button>
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => void openExternal('explorer', selectedFile.path)} title="在资源管理器中显示此文件">
                    <FolderOpen size={12} />
                  </button>
                </>
              )}
              {!previewUntracked && (
                <div className="seg" role="tablist" aria-label="差异范围">
                  <button type="button" role="tab" aria-selected={!diffStaged} className={'seg__btn' + (!diffStaged ? ' is-active' : '')} disabled={!canWorkspaceTab} onClick={() => setDiffStaged(false)}>工作区</button>
                  <button type="button" role="tab" aria-selected={diffStaged} className={'seg__btn' + (diffStaged ? ' is-active' : '')} disabled={!canStagedTab} onClick={() => setDiffStaged(true)}>已暂存</button>
                </div>
              )}
            </div>
            <button type="button" className="icon-btn" title="刷新状态" aria-label="刷新状态" onClick={() => refresh()}><RefreshCw size={14} /></button>
          </div>
        ) : (
          <div className="wt-main__head">
            <div className="wt-main__file"><div className="wt-main__file-name" style={{ color: 'var(--muted)', fontFamily: 'var(--font)' }}>{repoEmpty ? '空仓库' : '差异预览'}</div></div>
            <button type="button" className="icon-btn" title="刷新状态" aria-label="刷新状态" onClick={() => refresh()}><RefreshCw size={14} /></button>
          </div>
        )}
        <div className={'wt-main__body' + (diffLoading && diff && !previewUntracked ? ' is-refreshing' : '')}>
          {!selectedFile ? (
            files.length === 0 ? (
              <div className="wb-empty">
                <EmptyState
                  icon={repoEmpty ? <GitCommitHorizontal size={22} /> : <CheckCircle2 size={22} />}
                  title={repoEmpty ? '这个仓库还是空的' : '工作区干净'}
                >
                  {emptyActions}
                </EmptyState>
              </div>
            ) : (
              <EmptyState icon={<FileText size={22} />} title="选择一个文件查看差异" />
            )
          ) : previewUntracked ? (
            <div className="wb-preview">
              <div className="wb-preview__bar">
                <span className="badge badge--blue">新文件</span>
                {preview && (
                  <>
                    <span>{fmtSize(preview.size)}</span>
                    {!preview.binary && <span>{preview.content.split('\n').length} 行</span>}
                  </>
                )}
                {preview?.truncated && <span className="badge badge--amber">仅显示前 512KB</span>}
                <span style={{ flex: 1 }} />
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPreviewKey((k) => k + 1)} title="重新读取文件内容">
                  <RefreshCw size={12} /> 重新读取
                </button>
              </div>
              {previewLoading && !preview ? (
                <div className="center-load"><Spinner /> 正在读取文件内容…</div>
              ) : previewError ? (
                <div className="wb-preview__error" role="alert">
                  <AlertTriangle size={15} />
                  <div style={{ flex: 1 }}>
                    <div>读取文件失败</div>
                    <div className="wb-preview__error-detail">{previewError}</div>
                  </div>
                  <button type="button" className="btn btn--sm" onClick={() => setPreviewKey((k) => k + 1)}>重试</button>
                </div>
              ) : preview?.binary ? (
                <div className="diff-empty">二进制文件，无法以文本方式预览。可点击「编辑」查看或「资源管理器」定位文件。</div>
              ) : preview ? (
                <>
                  {preview.truncated && <div className="diff-truncated-note">文件过大，仅显示前 512KB 内容。</div>}
                  <pre className="wb-preview__code" tabIndex={0} aria-label={selectedFile.path + ' 文件内容'}>{preview.content}</pre>
                </>
              ) : null}
            </div>
          ) : selectedFile.conflicted ? (
            <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="warn-box">
                <AlertTriangle size={15} />
                <div style={{ flex: 1 }}>
                  该文件存在冲突标记，需要先解决冲突并标记为已解决才能继续提交或完成当前操作。
                  <div style={{ marginTop: 8 }}>
                    <button className="btn btn--sm btn--primary" onClick={() => navigate('conflicts')}>前往冲突解决 <ChevronRight size={13} /></button>
                  </div>
                </div>
              </div>
              {diff && <div className="code-panel"><DiffView unified={diff.unified} binary={diff.binary} /></div>}
            </div>
          ) : diffLoading && !diff ? (
            <div className="center-load"><Spinner /> 正在计算差异…</div>
          ) : diff ? (
            <>
              {(diff.oldText !== null || diff.newText !== null) && !diff.binary && (
                <div style={{ display: 'flex', gap: 14, padding: '8px 16px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', fontSize: 11.5, color: 'var(--muted)', alignItems: 'center' }}>
                  <span>旧 {diff.oldText === null ? '—' : diff.oldText.split('\n').length + ' 行'}</span>
                  <span>→</span>
                  <span>新 {diff.newText === null ? '—' : diff.newText.split('\n').length + ' 行'}</span>
                  {diff.untracked && <span className="badge badge--blue">新文件</span>}
                  {diff.binary && <span className="badge badge--purple">二进制</span>}
                </div>
              )}
              {diff.unified.length > 2 * 1024 * 1024 && <div className="diff-truncated-note">差异内容过大，已截断显示。</div>}
              <DiffView
                unified={diff.unified}
                binary={diff.binary}
                staged={diffStaged}
                hunkBusy={hunkBusy}
                hunkDisabled={opBusy}
                onStageHunk={handleStageHunk}
                onStageLines={handleStageLines}
              />
            </>
          ) : (
            <div className="diff-empty">暂时无法读取该文件的差异。</div>
          )}
        </div>
      </section>

      {stashOpen && (
        <Modal
          title="暂存当前更改"
          icon={<Archive size={16} />}
          onClose={() => { if (!stashing) setStashOpen(false); }}
          footer={(
            <>
              <button type="button" className="btn" disabled={stashing} onClick={() => setStashOpen(false)}>取消</button>
              <button type="button" className="btn btn--primary" disabled={stashing} onClick={() => void doStash()}>
                {stashing ? <Spinner size={13} /> : <Archive size={13} />} 放进暂存箱
              </button>
            </>
          )}
        >
          <div className="wb-stash-form">
            <label className="field">
              <span className="field__label">暂存说明（可选）</span>
              <input
                className="input"
                autoFocus
                type="text"
                value={stashMessage}
                onChange={(e) => setStashMessage(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void doStash(); } }}
                placeholder="例如：登录页草稿"
                disabled={stashing}
                aria-label="暂存说明"
              />
            </label>
            <label className="check" title="连同未跟踪文件一起暂存（git stash push -u）">
              <input type="checkbox" checked={stashUntracked} onChange={(e) => setStashUntracked(e.target.checked)} disabled={stashing} /> 包含未跟踪文件
            </label>
            {stashError && (
              <div className="wb-modal-error" role="alert">
                <AlertTriangle size={13} />
                <div style={{ flex: 1 }}>
                  <div>暂存失败</div>
                  <pre>{stashError}</pre>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {editorOpen && (
        <FileEditorModal
          repo={repo}
          path={editorPath}
          initialContent={editorPath === null ? '' : undefined}
          onClose={() => setEditorOpen(false)}
          onSaved={(savedPath, created) => {
            setEditorOpen(false);
            refresh();
            toast.success(created ? '已新建 ' + fileBase(savedPath) : '已保存 ' + fileBase(savedPath));
          }}
        />
      )}

      {historyPath && (
        <FileHistoryModal
          repo={repo}
          path={historyPath}
          onClose={() => setHistoryPath(null)}
          onRefresh={refresh}
        />
      )}
    </div>
  );
}

function FileRow(props: {
  f: FileStatus;
  code: string;
  active: boolean;
  onSelect: () => void;
  onStage: (() => void) | null;
  onUnstage: (() => void) | null;
  onDiscard: (() => void) | null;
  conflictMode?: boolean;
  onResolve?: () => void;
  rowBusy?: boolean;
  actionsDisabled?: boolean;
}) {
  const { f, code, active, onSelect, onStage, onUnstage, onDiscard, conflictMode, onResolve, rowBusy, actionsDisabled } = props;
  const dir = fileDir(f.path);
  const base = fileBase(f.path);
  return (
    <div className={'wt-file' + (active ? ' is-active' : '')} onClick={onSelect} role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}>
      <StatusCode code={code} />
      <div className="wt-file__main">
        <div className="wt-file__name" title={f.path}>{base}</div>
        {dir && <div className="wt-file__dir">{dir}</div>}
      </div>
      <div className="wt-file__actions" onClick={(e) => e.stopPropagation()}>
        {conflictMode ? (
          <button type="button" className="btn btn--sm btn--danger" onClick={onResolve} title="解决冲突"><AlertTriangle size={12} /> 解决</button>
        ) : (
          <>
            {onStage && <button type="button" className="icon-btn icon-btn--sm" disabled={actionsDisabled || rowBusy} onClick={onStage} title="暂存此文件（git add）" aria-label={'暂存 ' + f.path}>{rowBusy ? <Spinner size={12} /> : <Plus size={14} />}</button>}
            {onUnstage && <button type="button" className="icon-btn icon-btn--sm" disabled={actionsDisabled || rowBusy} onClick={onUnstage} title="取消暂存（git restore --staged）" aria-label={'取消暂存 ' + f.path}>{rowBusy ? <Spinner size={12} /> : <Minus size={14} />}</button>}
            {onDiscard && <button type="button" className="icon-btn icon-btn--sm icon-btn--danger" disabled={actionsDisabled || rowBusy} onClick={onDiscard} title={f.untracked ? '删除未跟踪文件' : '放弃更改（git restore）'} aria-label={(f.untracked ? '删除未跟踪文件 ' : '放弃更改 ') + f.path}>{rowBusy ? <Spinner size={12} /> : <Trash2 size={13} />}</button>}
          </>
        )}
      </div>
    </div>
  );
}
