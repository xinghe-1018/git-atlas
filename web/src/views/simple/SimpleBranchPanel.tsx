import { useEffect, useRef, useState } from 'react';
import { Check, GitBranch, Loader2, Plus, Search } from 'lucide-react';
import type { BranchInfo, RepoInfo, WorktreeStatus } from '@shared/types';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { SmError } from './SmError';
import { autoCommitMessage, plainError, type PlainError } from './shared';

interface Props {
  repo: string;
  info: RepoInfo;
  status: WorktreeStatus | null;
  draft: string;
  onDraftChange: (value: string) => void;
  refresh: () => void;
  onNotice: (text: string, tone?: 'ok' | 'warn') => void;
  onClose: () => void;
}

type Pending = { kind: 'switch' | 'create'; name: string };
type Busy = null | 'switch' | 'create' | 'save-switch' | 'stash-switch';

function joinDetail(...parts: (string | undefined)[]): string | undefined {
  const text = parts.filter((p): p is string => !!p).join('\n');
  return text || undefined;
}

function appendSuffix(title: string, suffix: string): string {
  if (!suffix) return title;
  return title.replace(/[。！？!?.]+$/, '') + suffix;
}

function autoStashMessage(): string {
  return autoCommitMessage().replace(/^保存修改/, '暂存改动');
}

/** 顶栏分支切换：搜索/切换本地分支；有未保存修改时先选保存、暂存或取消；也能新建并切换。 */
export function SimpleBranchPanel({ repo, info, status, draft, onDraftChange, refresh, onNotice, onClose }: Props) {
  const [branches, setBranches] = useState<BranchInfo[] | null>(null);
  const [current, setCurrent] = useState<string | null>(info.branch);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [newName, setNewName] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const busyRef = useRef(false);
  const [error, setError] = useState<PlainError | null>(null);

  async function loadBranches() {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listBranches(repo);
      setBranches(res.local.filter((b) => !b.isRemote));
      setCurrent(res.current ?? info.branch);
    } catch (err) {
      setError(plainError(err, '没能读取分支列表，请再试一次。'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadBranches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo]);

  const dirty = status ? !status.clean : true;
  const activeBranch = current ?? info.branch;
  const local = branches ?? [];
  const sorted = [...local].sort((a, b) => {
    const cur = Number(b.current || b.name === activeBranch) - Number(a.current || a.name === activeBranch);
    if (cur !== 0) return cur;
    return (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0) || a.name.localeCompare(b.name);
  });
  const q = query.trim().toLowerCase();
  const visible = q
    ? sorted.filter((b) => b.name.toLowerCase().includes(q) || (b.subject || '').toLowerCase().includes(q))
    : sorted;
  const locked = busy !== null || loading;

  function requestClose() {
    if (busyRef.current) return;
    onClose();
  }

  function runCheckout(target: Pending) {
    return target.kind === 'create'
      ? api.createBranch(repo, { name: target.name, checkout: true })
      : api.checkoutBranch(repo, target.name);
  }

  function switchNotice(target: Pending, stashed: boolean): string {
    const base = target.kind === 'create'
      ? `已经新建并切换到 ${target.name}`
      : `已经切换到 ${target.name}`;
    return base + (stashed ? '，改动已放进暂存箱' : '') + '。';
  }

  async function switchNow(target: Pending) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(target.kind === 'create' ? 'create' : 'switch');
    setError(null);
    try {
      const res = await runCheckout(target);
      if (res.conflicted) {
        setError({ title: '切换时出现了冲突，请先处理。', detail: res.output || res.message || undefined });
        refresh();
        return;
      }
      if (res.ok === false) {
        setError(plainError(res, `没能切换到 ${target.name}，请再试一次。`));
        refresh();
        return;
      }
      refresh();
      onClose();
      onNotice(switchNotice(target, false));
    } catch (err) {
      setError(plainError(err, `没能切换到 ${target.name}，请再试一次。`));
      refresh();
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  async function restoreStash(stashed: boolean): Promise<{ suffix: string; detail?: string }> {
    if (!stashed) return { suffix: '' };
    try {
      const applied = await api.stashApply(repo, 0, false);
      if (applied.ok === false) {
        return { suffix: '，改动还在暂存箱里。', detail: applied.output || applied.message || undefined };
      }
      if (applied.conflicted) {
        return { suffix: '，改动放回时遇到冲突，还在暂存箱里。', detail: applied.output || undefined };
      }
      try {
        await api.stashDrop(repo, 0);
        return { suffix: '，改动已经放回。' };
      } catch {
        return { suffix: '，改动已经放回，暂存箱里还留着一份。' };
      }
    } catch (err) {
      const plain = plainError(err, '改动还在暂存箱里。');
      return { suffix: '，改动还在暂存箱里。', detail: plain.detail };
    }
  }

  async function saveThenSwitch(target: Pending) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('save-switch');
    setError(null);
    let saved = false;
    try {
      try {
        const res = await api.save({ repo, message: draft.trim() || undefined, push: false });
        saved = res.created;
        if (saved) onDraftChange('');
      } catch (err) {
        setError(plainError(err, '没能保存，请先处理再切换。'));
        refresh();
        return;
      }
      const prefix = saved ? '已经保存了修改，但没能切换：' : '没能切换：';
      try {
        const res = await runCheckout(target);
        if (res.conflicted) {
          setPending(null);
          setError({ title: `${prefix}切换时出现了冲突，请先处理。`, detail: res.output || res.message || undefined });
          refresh();
          return;
        }
        if (res.ok === false) {
          const plain = plainError(res, '请再试一次。');
          setPending(null);
          setError({ title: prefix + plain.title, detail: plain.detail });
          refresh();
          return;
        }
        refresh();
        onClose();
        onNotice(saved ? `已保存并切换到 ${target.name}。` : switchNotice(target, false));
      } catch (err) {
        const plain = plainError(err, '请再试一次。');
        setPending(null);
        setError({ title: prefix + plain.title, detail: plain.detail });
        refresh();
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  async function stashThenSwitch(target: Pending) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('stash-switch');
    setError(null);
    try {
      let stashed = false;
      try {
        const pushed = await api.stashPush(repo, {
          includeUntracked: true,
          message: draft.trim() || autoStashMessage(),
        });
        if (pushed.ok === false) {
          setError(plainError(pushed, '没能暂存这些改动，请再试一次。'));
          refresh();
          return;
        }
        stashed = !/No local changes to save/i.test(pushed.output || '');
      } catch (err) {
        setError(plainError(err, '没能暂存这些改动，请再试一次。'));
        refresh();
        return;
      }
      try {
        const res = await runCheckout(target);
        if (res.conflicted || res.ok === false) {
          const plain = res.conflicted
            ? { title: '切换时出现了冲突，请先处理。', detail: res.output || res.message || undefined }
            : plainError(res, '请再试一次。');
          const restore = await restoreStash(stashed);
          setPending(null);
          setError({ title: appendSuffix(`没能切换：${plain.title}`, restore.suffix), detail: joinDetail(plain.detail, restore.detail) });
          refresh();
          return;
        }
        onDraftChange('');
        refresh();
        onClose();
        onNotice(switchNotice(target, stashed));
      } catch (err) {
        const plain = plainError(err, '请再试一次。');
        const restore = await restoreStash(stashed);
        setPending(null);
        setError({ title: appendSuffix(`没能切换：${plain.title}`, restore.suffix), detail: joinDetail(plain.detail, restore.detail) });
        refresh();
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  function startSwitch(branch: BranchInfo) {
    if (busyRef.current) return;
    const isCurrent = branch.current || branch.name === activeBranch;
    if (isCurrent) {
      onClose();
      return;
    }
    setError(null);
    const target: Pending = { kind: 'switch', name: branch.name };
    if (dirty) {
      setPending(target);
      return;
    }
    void switchNow(target);
  }

  function beginCreate() {
    if (busyRef.current) return;
    const name = newName.trim();
    if (!name) {
      setError({ title: '请先填写新分支名称。' });
      return;
    }
    if (local.some((b) => b.name === name)) {
      setError({ title: '已经有同名的分支了，换个名字试试。' });
      return;
    }
    setError(null);
    const target: Pending = { kind: 'create', name };
    if (dirty) {
      setPending(target);
      return;
    }
    void switchNow(target);
  }

  const pendingTitle = pending?.kind === 'create'
    ? `新建并切到「${pending.name}」前，未保存的修改怎么办？`
    : pending ? `切到「${pending.name}」前，未保存的修改怎么办？` : '';

  return (
    <Modal
      title="切换分支"
      icon={<GitBranch size={16} />}
      onClose={requestClose}
      closeOnOverlay={busy === null}
      footer={
        <button type="button" className="btn" disabled={busy !== null} onClick={requestClose}>
          取消
        </button>
      }
    >
      <div className="sm-branchpanel">
        {error && <SmError error={error} onDismiss={() => setError(null)} />}

        {pending ? (
          <div className="sm-branchchoice" role="group" aria-label="处理未保存的修改">
            <div className="sm-branchchoice__title">{pendingTitle}</div>
            <div className="sm-branchchoice__actions">
              <button
                type="button"
                className="sm-btn sm-btn--primary"
                disabled={busy !== null}
                onClick={() => { if (pending) void saveThenSwitch(pending); }}
              >
                {busy === 'save-switch' && <Loader2 size={13} className="sm-spin" />}
                {busy === 'save-switch' ? '正在保存并切换…' : '先保存再切换'}
              </button>
              <button
                type="button"
                className="sm-btn sm-btn--secondary"
                disabled={busy !== null}
                onClick={() => { if (pending) void stashThenSwitch(pending); }}
              >
                {busy === 'stash-switch' && <Loader2 size={13} className="sm-spin" />}
                {busy === 'stash-switch' ? '正在暂存并切换…' : '暂存改动再切换'}
              </button>
              <button
                type="button"
                className="sm-btn sm-btn--ghost"
                disabled={busy !== null}
                onClick={requestClose}
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="sm-branchpanel__search">
              <Search size={13} aria-hidden="true" />
              <input
                className="sm-input"
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索分支"
                aria-label="搜索分支"
                autoComplete="off"
                spellCheck={false}
                disabled={busy !== null}
              />
            </div>

            {busy && (
              <div className="sm-loading">
                <Loader2 size={13} className="sm-spin" />
                {busy === 'create' ? '正在新建分支…' : '正在切换分支…'}
              </div>
            )}

            {branches === null && loading ? (
              <div className="sm-loading">
                <Loader2 size={14} className="sm-spin" /> 正在读取分支…
              </div>
            ) : branches === null ? (
              <button type="button" className="sm-textbtn" onClick={() => void loadBranches()}>重新读取分支</button>
            ) : (
              <div className="sm-branchpanel__list" role="group" aria-label="本地分支">
                {visible.length === 0 ? (
                  <div className="sm-branchpanel__empty">{q ? '没有找到这个分支。' : '还没有分支。'}</div>
                ) : visible.map((b) => {
                  const isCurrent = b.current || b.name === activeBranch;
                  return (
                    <button
                      key={b.fullName || b.name}
                      type="button"
                      className={`sm-branchrow${isCurrent ? ' is-current' : ''}`}
                      aria-current={isCurrent ? 'true' : undefined}
                      disabled={locked}
                      onClick={() => startSwitch(b)}
                    >
                      <GitBranch size={14} className="sm-branchrow__icon" aria-hidden="true" />
                      <span className="sm-branchrow__main">
                        <span className="sm-branchrow__name">{b.name}</span>
                        {b.subject && <span className="sm-branchrow__sub">{b.subject}</span>}
                      </span>
                      {isCurrent && (
                        <span className="sm-branchrow__cur">
                          <Check size={12} strokeWidth={2.5} aria-hidden="true" /> 当前
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="sm-branchpanel__new">
              <input
                id="sm-new-branch"
                className="sm-input"
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    beginCreate();
                  }
                }}
                placeholder="新建分支名称"
                aria-label="新建分支名称"
                autoComplete="off"
                spellCheck={false}
                disabled={locked}
              />
              <button
                type="button"
                className="sm-btn sm-btn--secondary"
                disabled={locked || !newName.trim()}
                onClick={beginCreate}
              >
                {busy === 'create' ? <Loader2 size={13} className="sm-spin" /> : <Plus size={13} aria-hidden="true" />}
                {busy === 'create' ? '正在新建' : '新建并切换'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
