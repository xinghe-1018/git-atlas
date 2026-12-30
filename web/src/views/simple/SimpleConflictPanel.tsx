import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import { api } from '../../api';
import { useConfirm } from '../../components/Confirm';
import { fileBase } from '../../lib/format';
import { SmError } from './SmError';
import {
  opAbortLabel, opContinueLabel, operationWord, plainError, type PlainError, type SimpleViewProps,
} from './shared';

type Busy = 'resolve' | 'continue' | 'abort' | null;

interface SideChoice {
  strategy: 'ours' | 'theirs' | 'both';
  title: string;
  sub: string;
  confirm: string;
  effect: string;
}

function choicesFor(type: string | undefined): SideChoice[] {
  if (type === 'rebase') {
    return [
      { strategy: 'theirs', title: '保留我这次的修改', sub: '我正在移动的这次保存的内容', confirm: '保留我这次的修改？', effect: '目标分支里这个文件原来的内容会被替换。' },
      { strategy: 'ours', title: '用目标分支的版本', sub: '目标分支里这个文件原来的内容', confirm: '用目标分支的版本？', effect: '我这次保存里对这个文件的修改会被丢掉。' },
      { strategy: 'both', title: '两个版本都保留', sub: '两边的修改都留下', confirm: '两个版本都保留？', effect: '两边的修改会同时写进这个文件，可能还需要再整理文字。' },
    ];
  }
  return [
    { strategy: 'ours', title: '保留我这边的版本', sub: '我这边原来的内容', confirm: '保留我这边的版本？', effect: '另一边对这个文件的修改会被丢掉。' },
    { strategy: 'theirs', title: '用另一边的版本', sub: '另一边带来的修改', confirm: '用另一边的版本？', effect: '我这边对这个文件的修改会被丢掉。' },
    { strategy: 'both', title: '两个版本都保留', sub: '两边的修改都留下', confirm: '两个版本都保留？', effect: '两边的修改会同时写进这个文件，可能还需要再整理文字。' },
  ];
}

export function SimpleConflictPanel({ repo, info, status, refresh, openPro, onNotice }: SimpleViewProps & { onNotice: (text: string) => void }) {
  const confirm = useConfirm();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<PlainError | null>(null);

  const op = info.operation;
  const conflicted = (status?.files ?? []).filter((f) => f.conflicted);
  const selected = conflicted.find((f) => f.path === selectedPath) || conflicted[0] || null;
  const choices = choicesFor(op?.type);

  async function resolve(path: string, c: SideChoice) {
    if (busy) return;
    const ok = await confirm({
      title: c.confirm,
      message: c.effect,
      confirmLabel: '确定',
      cancelLabel: '取消',
      danger: c.strategy !== 'both',
    });
    if (!ok) return;
    setBusy('resolve');
    setError(null);
    try {
      const res = await api.resolveConflict(repo, { path, strategy: c.strategy });
      onNotice(res.conflicted ? '这个文件处理好了，接着处理下一个。' : '这个文件处理好了。');
      setSelectedPath(null);
      refresh();
    } catch (err) {
      setError(plainError(err, '这个文件还没有处理好，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  }

  async function doContinue() {
    if (busy) return;
    setBusy('continue');
    setError(null);
    try {
      const res = await api.opContinue(repo);
      const word = op ? operationWord(op.type) : '操作';
      onNotice(res.conflicted ? '还有冲突要处理。' : word + '完成了。');
      refresh();
    } catch (err) {
      setError(plainError(err, '还没有完成，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  }

  async function doAbort() {
    if (busy || !op) return;
    const word = operationWord(op.type);
    const ok = await confirm({
      title: opAbortLabel(op.type) + '？',
      message: '已经做好的处理会退回去，原来的内容会回来。',
      confirmLabel: '取消这次' + word,
      cancelLabel: '继续处理',
      danger: true,
    });
    if (!ok) return;
    setBusy('abort');
    setError(null);
    try {
      await api.opAbort(repo);
      onNotice('已经取消了这次' + word + '。');
      setSelectedPath(null);
      refresh();
    } catch (err) {
      setError(plainError(err, '没有取消成功，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  }

  if (conflicted.length === 0) {
    if (!op) return null;
    const word = operationWord(op.type);
    return (
      <section className="sm-panel sm-panel--ok" aria-label="继续未完成的操作">
        <div className="sm-panel__head">
          <span className="sm-panel__title">
            <CheckCircle2 size={15} /> 冲突已解决，{word}还没完成
          </span>
        </div>
        {op.detail && <div className="sm-panel__sub">{op.detail}</div>}
        {error && <SmError error={error} onDismiss={() => setError(null)} />}
        <div className="sm-panel__actions">
          <button type="button" className="sm-btn sm-btn--primary" disabled={!!busy} onClick={() => void doContinue()}>
            {busy === 'continue' && <Loader2 size={14} className="sm-spin" />}
            {busy === 'continue' ? '正在处理' : opContinueLabel(op.type)}
          </button>
          <button type="button" className="sm-textbtn sm-textbtn--danger" disabled={!!busy} onClick={() => void doAbort()}>
            {opAbortLabel(op.type)}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="sm-panel sm-panel--warn" aria-label="解决冲突">
      <div className="sm-panel__head">
        <span className="sm-panel__title">
          <AlertTriangle size={15} />
          {op ? '正在' + operationWord(op.type) + '，' : ''}{conflicted.length} 个文件有冲突
        </span>
        <button type="button" className="sm-textbtn" onClick={() => openPro('conflicts')}>
          查看具体内容
        </button>
      </div>
      {op?.detail && <div className="sm-panel__sub">{op.detail}</div>}

      {conflicted.length > 1 && (
        <div className="sm-conflict__files" role="tablist" aria-label="有冲突的文件">
          {conflicted.map((f) => {
            const isSel = selected?.path === f.path;
            return (
              <button
                key={f.path}
                type="button"
                role="tab"
                aria-selected={isSel}
                title={f.path}
                className={`sm-cfile${isSel ? ' is-active' : ''}`}
                onClick={() => setSelectedPath(f.path)}
              >
                {fileBase(f.path)}
              </button>
            );
          })}
        </div>
      )}

      {selected && (
        <>
          <div className="sm-conflict__file">
            <span className="sm-file__mark sm-file__mark--conf">冲突</span>
            <span className="sm-cfile__full">{selected.path}</span>
          </div>
          <div className="sm-choices">
            {choices.map((c) => (
              <button key={c.strategy} type="button" className="sm-choice" disabled={!!busy} onClick={() => void resolve(selected.path, c)}>
                <span className="sm-choice__title">{c.title}</span>
                <span className="sm-choice__sub">{c.sub}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {error && <SmError error={error} onDismiss={() => setError(null)} />}

      {op && (
        <div className="sm-panel__foot">
          <button type="button" className="sm-textbtn sm-textbtn--danger" disabled={!!busy} onClick={() => void doAbort()}>
            <X size={12} /> {opAbortLabel(op.type)}
          </button>
          {busy && (
            <span className="sm-panel__busy">
              <Loader2 size={13} className="sm-spin" /> 正在处理…
            </span>
          )}
        </div>
      )}
    </section>
  );
}
