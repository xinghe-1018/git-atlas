import { useState } from 'react';
import {
  AlertTriangle, ArrowRight, CheckCircle2, ChevronRight, CircleCheckBig, FileWarning, Play, Undo2, XCircle,
} from 'lucide-react';
import { api } from '../../api';
import { useConfirm } from '../../components/Confirm';
import { Spinner } from '../../components/ui';
import { fileBase, fileDir } from '../../lib/format';
import { SmError } from './SmError';
import {
  opAbortLabel, opContinueLabel, operationWord, plainError, type PlainError, type SimpleViewProps,
} from './shared';

type Busy = 'resolve' | 'continue' | 'abort' | null;
interface Notice { tone: 'ok' | 'warn'; title: string; detail?: string }

interface SideChoice {
  strategy: 'ours' | 'theirs' | 'both';
  title: string;
  sub: string;
  confirm: string;
  effect: string;
}

export function SimpleConflictsView({ repo, info, status, refresh, goTab, openPro }: SimpleViewProps) {
  const confirm = useConfirm();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<PlainError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const op = info.operation;
  const conflicted = (status?.files ?? []).filter((f) => f.conflicted);
  const selected = conflicted.find((f) => f.path === selectedPath) || conflicted[0] || null;

  const choices: SideChoice[] = op?.type === 'rebase'
    ? [
      { strategy: 'theirs', title: '保留我这次的修改', sub: '我正在移动的这次保存的内容', confirm: '保留我这次的修改？', effect: '目标分支里这个文件原来的内容会被替换。' },
      { strategy: 'ours', title: '用目标分支的版本', sub: '目标分支里这个文件原来的内容', confirm: '用目标分支的版本？', effect: '我这次保存里对这个文件的修改会被丢掉。' },
      { strategy: 'both', title: '两个版本都保留', sub: '两边的修改都留下', confirm: '两个版本都保留？', effect: '两边的修改会同时写进这个文件，可能还需要再整理文字。' },
    ]
    : [
      { strategy: 'ours', title: '保留我这边的版本', sub: '我这边原来的内容', confirm: '保留我这边的版本？', effect: '另一边对这个文件的修改会被丢掉。' },
      { strategy: 'theirs', title: '用另一边的版本', sub: '另一边带来的修改', confirm: '用另一边的版本？', effect: '我这边对这个文件的修改会被丢掉。' },
      { strategy: 'both', title: '两个版本都保留', sub: '两边的修改都留下', confirm: '两个版本都保留？', effect: '两边的修改会同时写进这个文件，可能还需要再整理文字。' },
    ];

  const resolve = async (path: string, c: SideChoice) => {
    if (busy) return;
    const ok = await confirm({
      title: c.confirm,
      message: c.effect,
      confirmLabel: '就这样',
      cancelLabel: '再想想',
      danger: c.strategy !== 'both',
    });
    if (!ok) return;
    setBusy('resolve');
    setError(null);
    setNotice(null);
    try {
      const res = await api.resolveConflict(repo, { path, strategy: c.strategy });
      if (res.conflicted) {
        setNotice({ tone: 'warn', title: '这个文件处理好了，但还有冲突', detail: '请接着解决下面的文件。' });
      } else {
        setNotice({ tone: 'ok', title: '这个文件处理好了' });
      }
      setSelectedPath(null);
      refresh();
    } catch (e) {
      setError(plainError(e, '这个文件还没有处理好，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const doContinue = async () => {
    if (busy) return;
    setBusy('continue');
    setError(null);
    setNotice(null);
    try {
      const res = await api.opContinue(repo);
      if (res.conflicted) {
        setNotice({ tone: 'warn', title: '还有冲突需要解决', detail: '把下面的冲突也解决掉。' });
      } else {
        const word = op ? operationWord(op.type) : '';
        setNotice({ tone: 'ok', title: '处理好了', detail: op?.type === 'merge' ? '合并完成了。' : op ? word + '完成了。' : undefined });
      }
      refresh();
    } catch (e) {
      setError(plainError(e, '还没有完成，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const doAbort = async () => {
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
    setNotice(null);
    try {
      await api.opAbort(repo);
      setNotice({ tone: 'ok', title: '已经取消了这次' + word });
      setSelectedPath(null);
      refresh();
    } catch (e) {
      setError(plainError(e, '没有取消成功，请再试一次。'));
      refresh();
    } finally {
      setBusy(null);
    }
  };

  // 没有冲突：根据是否还有未完成的合并/变基给出下一步
  if (conflicted.length === 0) {
    if (op) {
      return (
        <div className="sm-page">
          <section className="sm-card sm-done">
            <div className="sm-done__badge"><CheckCircle2 size={56} strokeWidth={1.8} /></div>
            <h1 className="sm-title sm-title--center">冲突都解决好了</h1>
            {op.detail && <p className="sm-done__time">{op.detail}</p>}
            {notice && (
              <div className={'sm-result sm-result--' + notice.tone} role="status">
                <CheckCircle2 size={26} /><span>{notice.title}</span>
              </div>
            )}
            {error && <SmError error={error} />}
            <div className="sm-sync-actions">
              <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" disabled={!!busy} onClick={() => void doContinue()}>
                {busy === 'continue' ? <><Spinner size={24} /> 正在处理…</> : <><Play size={26} /> {opContinueLabel(op.type)}</>}
              </button>
              <button type="button" className="sm-btn sm-btn--secondary sm-btn--block" disabled={!!busy} onClick={() => void doAbort()}>
                <Undo2 size={22} /> {opAbortLabel(op.type)}
              </button>
            </div>
          </section>
        </div>
      );
    }
    return (
      <div className="sm-page">
        <section className="sm-card sm-done">
          <div className="sm-done__badge"><CheckCircle2 size={56} strokeWidth={1.8} /></div>
          <h1 className="sm-title sm-title--center">{notice ? notice.title : '现在没有冲突'}</h1>
          {notice?.detail && <p className="sm-sub sm-sub--center">{notice.detail}</p>}
          {error && <SmError error={error} />}
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" onClick={() => goTab('save')}>
            回到保存修改
          </button>
        </section>
      </div>
    );
  }

  const selectedDir = selected ? fileDir(selected.path) : '';

  return (
    <div className="sm-page">
      <div className="sm-page__head">
        <h1 className="sm-title">解决冲突</h1>
      </div>

      {op && (
        <div className="sm-banner sm-banner--warn" role="status">
          <AlertTriangle size={26} />
          <div className="sm-banner__body">
            <div className="sm-banner__title">正在{operationWord(op.type)}，还有 {conflicted.length} 个文件冲突</div>
            {op.detail && <div className="sm-banner__sub">{op.detail}</div>}
          </div>
        </div>
      )}

      {notice && (
        <div className={'sm-result sm-result--' + notice.tone} role="status">
          {notice.tone === 'ok' ? <CheckCircle2 size={26} /> : <AlertTriangle size={26} />}
          <div>
            <div>{notice.title}</div>
            {notice.detail && <div className="sm-result__detail">{notice.detail}</div>}
          </div>
        </div>
      )}
      {error && <SmError error={error} />}

      <h2 className="sm-section-title">先选一个要处理的文件</h2>
      <ul className="sm-conflict-list" aria-label="有冲突的文件">
        {conflicted.map((f) => {
          const isSel = selected?.path === f.path;
          const dir = fileDir(f.path);
          return (
            <li key={f.path}>
              <button type="button" className={'sm-file-row sm-file-row--btn sm-conflict-row' + (isSel ? ' is-active' : '')}
                aria-pressed={isSel} onClick={() => setSelectedPath(f.path)}>
                <span className="sm-file-row__icon sm-file-row__icon--conf"><FileWarning size={26} /></span>
                <span className="sm-file-row__body">
                  <span className="sm-file-row__name">{fileBase(f.path)}</span>
                  {dir && <span className="sm-file-row__dir">{dir}</span>}
                </span>
                <span className="sm-file-tag sm-file-tag--conf">有冲突</span>
                <ChevronRight size={24} className="sm-timeline__chev" />
              </button>
            </li>
          );
        })}
      </ul>

      {selected && (
        <section className="sm-card sm-conflict-detail">
          <div className="sm-conflict-detail__file">
            <FileWarning size={26} />
            <div>
              <div className="sm-conflict-detail__name">{fileBase(selected.path)}</div>
              {selectedDir && <div className="sm-conflict-detail__dir">{selectedDir}</div>}
            </div>
          </div>
          <h2 className="sm-subtitle">这个文件两边都改了，选一个你要保留的：</h2>

          <div className="sm-choices">
            {choices.map((c) => (
              <button key={c.strategy} type="button" className={'sm-choice sm-choice--' + c.strategy} disabled={!!busy} onClick={() => void resolve(selected.path, c)}>
                <span className="sm-choice__icon">
                  {busy === 'resolve' ? <Spinner size={24} /> : c.strategy === 'both' ? <CircleCheckBig size={30} /> : <ArrowRight size={28} />}
                </span>
                <span className="sm-choice__text">
                  <span className="sm-choice__title">{c.title}</span>
                  <span className="sm-choice__sub">{c.sub}</span>
                </span>
              </button>
            ))}
          </div>

          <button type="button" className="sm-link sm-link--center sm-conflict-detail__more" onClick={() => openPro('conflicts')}>
            先看看两个版本的具体内容
          </button>
        </section>
      )}

      {op && (
        <button type="button" className="sm-btn sm-btn--danger-ghost sm-btn--block sm-conflict-abort" disabled={!!busy} onClick={() => void doAbort()}>
          <XCircle size={22} /> {opAbortLabel(op.type)}
        </button>
      )}
    </div>
  );
}
