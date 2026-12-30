import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileCode2, FolderOpen, Loader as LoaderIcon, Save } from 'lucide-react';
import { api, errorDetail, errorText } from '../api';
import { Modal } from './Modal';
import { Spinner } from './ui';
import { useToast } from './Toast';
import { ErrorNextSteps } from './ErrorNextSteps';

export interface FileEditorModalProps {
  repo: string;
  path?: string | null;
  initialContent?: string;
  title?: string;
  readOnly?: boolean;
  onClose: () => void;
  onSaved?: (path: string, created: boolean) => void;
}

/** 归一化用户输入的新文件路径：去首尾空白、反斜杠转正斜杠、去掉开头的 ./。 */
function cleanNewPath(input: string): string {
  return input.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function validateNewPath(input: string): string | null {
  const p = cleanNewPath(input);
  if (!p) return '请输入文件名（相对仓库路径，例如 src/app.ts）。';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return '请输入相对仓库根目录的路径，不要使用绝对路径。';
  const parts = p.split('/');
  if (parts.some((seg) => seg === '..')) return '路径不能包含 ..。';
  if (parts.some((seg) => seg === '.git')) return '不能编辑 .git 目录内的文件。';
  if (parts.some((seg) => seg === '')) return '路径中不能有连续斜杠或结尾斜杠。';
  return null;
}

export function FileEditorModal({
  repo, path = null, initialContent, title, readOnly = false, onClose, onSaved,
}: FileEditorModalProps) {
  const toast = useToast();
  const existing = Boolean(path);
  const [newPath, setNewPath] = useState('');
  const [content, setContent] = useState(existing ? '' : (initialContent ?? ''));
  const [loading, setLoading] = useState(existing);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [binary, setBinary] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [dirty, setDirty] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);
  const [opening, setOpening] = useState<'explorer' | 'editor' | null>(null);

  // 有 path 时从服务端读取内容；新建时直接使用 initialContent（若提供）。
  useEffect(() => {
    if (!path) {
      setLoading(false);
      setLoadError(null);
      setBinary(false);
      setTruncated(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setBinary(false);
    setTruncated(false);
    setDirty(false);
    (async () => {
      try {
        const res = await api.readFile(repo, path);
        if (cancelled) return;
        setContent(res.content);
        setBinary(res.binary);
        setTruncated(res.truncated);
      } catch (e) {
        if (!cancelled) setLoadError(e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [repo, path, reloadKey]);

  const cleanPath = existing ? (path as string) : cleanNewPath(newPath);
  const extPath = existing ? (path as string) : (validateNewPath(newPath) === null ? cleanPath : undefined);
  const canSave = !loading && !loadError && !binary && !truncated && !readOnly && !saving;

  const save = async () => {
    if (saving) return;
    if (!canSave) return;
    setSaveError(null);
    let target = path ?? '';
    if (!existing) {
      const err = validateNewPath(newPath);
      if (err) { setPathError(err); return; }
      setPathError(null);
      target = cleanNewPath(newPath);
    }
    setSaving(true);
    try {
      const res = await api.writeFile(repo, target, content, !existing);
      setDirty(false);
      const savedPath = res.path || target;
      const created = typeof res.created === 'boolean' ? res.created : !existing;
      toast.success(created ? '已创建：' + savedPath : '已保存：' + savedPath);
      onSaved?.(savedPath, created);
      onClose();
    } catch (e) {
      setSaveError(e);
      toast.error('保存失败', errorDetail(e) || errorText(e));
    } finally {
      setSaving(false);
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // Ctrl+S / Cmd+S 保存（只在本弹窗挂载期间生效）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      void saveRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openIn = async (target: 'explorer' | 'editor') => {
    if (opening) return;
    setOpening(target);
    try {
      await api.openExternal(repo, extPath, target);
    } catch (e) {
      toast.error(target === 'explorer' ? '无法在资源管理器中显示' : '无法用本机编辑器打开', errorDetail(e) || errorText(e));
    } finally {
      setOpening(null);
    }
  };

  const heading = title || (existing ? '编辑文件' : '新建文件');
  const footer = (
    <>
      <button type="button" className="btn btn--sm" onClick={() => void openIn('explorer')} disabled={opening !== null} title="在资源管理器中显示">
        {opening === 'explorer' ? <LoaderIcon size={13} className="spin" /> : <FolderOpen size={13} />}
        在资源管理器中显示
      </button>
      <button type="button" className="btn btn--sm" onClick={() => void openIn('editor')} disabled={!extPath || opening !== null} title={extPath ? '用本机编辑器打开' : '请先输入文件路径'} aria-label="用本机编辑器打开">
        {opening === 'editor' ? <LoaderIcon size={13} className="spin" /> : <ExternalLink size={13} />}
        用本机编辑器打开
      </button>
      <span className="spacer" />
      <button type="button" className="btn" onClick={onClose}>关闭</button>
      {!readOnly && (
        <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={!canSave} title="保存（Ctrl+S / Cmd+S）" aria-label="保存文件">
          {saving ? <LoaderIcon size={14} className="spin" /> : <Save size={14} />}
          {saving ? '保存中…' : '保存'}
        </button>
      )}
    </>
  );

  return (
    <Modal title={<><FileCode2 size={16} /> {heading}</>} onClose={onClose} size="xl" footer={footer}>
      <div className="file-edit">
        {existing ? (
          <div className="file-edit__pathbar">
            <span className="file-edit__path mono" title={path ?? ''}>{path}</span>
            {readOnly && <span className="badge badge--muted">只读</span>}
            {binary && <span className="badge badge--amber">二进制</span>}
          </div>
        ) : (
          <div className="field">
            <label className="field__label" htmlFor="file-edit-new-path">文件路径（相对仓库根目录，使用正斜杠 /）</label>
            <input
              id="file-edit-new-path"
              className="input input--mono"
              type="text"
              value={newPath}
              onChange={(e) => { setNewPath(e.target.value); setPathError(null); }}
              placeholder="src/app.ts"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={pathError ? true : undefined}
              disabled={saving}
            />
            {pathError && <div className="file-edit__hint file-edit__hint--err" role="alert">{pathError}</div>}
          </div>
        )}

        {loading && <div className="center-load"><Spinner size={14} /> 正在读取文件…</div>}

        {!loading && Boolean(loadError) && (
          <ErrorNextSteps
            error={loadError}
            repo={repo}
            onRetry={() => { setReloadKey((k) => k + 1); }}
            compact
          />
        )}

        {!loading && !loadError && binary && (
          <div className="file-edit__notice">
            这是二进制文件，无法在文本编辑器中编辑。可以改用本机编辑器打开。
          </div>
        )}

        {!loading && !loadError && !binary && (
          <>
            {truncated && (
              <div className="file-edit__notice file-edit__notice--warn">
                文件较大，仅加载了前部分内容。为避免覆盖完整文件，本弹窗已禁用保存；请用本机编辑器打开编辑。
              </div>
            )}
            {readOnly && (
              <div className="file-edit__notice">只读模式：可以查看和复制内容，但不能在此修改。</div>
            )}
            <textarea
              className="file-edit__area mono"
              value={content}
              onChange={(e) => { setContent(e.target.value); setDirty(true); }}
              readOnly={readOnly}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-label="文件内容"
              placeholder={existing ? '' : '在这里输入文件内容…'}
              autoFocus={!existing}
            />
          </>
        )}

        {!loading && !loadError && (
          <div className="file-edit__status small muted">
            {existing ? (readOnly ? '只读' : (dirty ? '有未保存的修改' : '内容未修改')) : (dirty ? '新文件未保存' : '新文件')}
            {!binary && !truncated && content.length > 0 && ' · ' + content.length + ' 字符'}
          </div>
        )}

        {Boolean(saveError) && (
          <ErrorNextSteps error={saveError} repo={repo} onRetry={() => void save()} compact />
        )}
      </div>
    </Modal>
  );
}
