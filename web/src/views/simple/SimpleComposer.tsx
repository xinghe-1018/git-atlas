import { useEffect, useRef, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { api } from '../../api';
import { fileBase, fileDir, relTime } from '../../lib/format';
import { SmError } from './SmError';
import { autoCommitMessage, filePlainStatus, plainError, type PlainError, type SimpleViewProps } from './shared';

/** 保存修改：单行输入 + 保存按钮，Enter 直接提交。 */
export function SimpleComposer({ repo, info, status, refresh, openPro }: SimpleViewProps) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);
  const [saved, setSaved] = useState<{ subject: string; at: string } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const wasDirty = useRef(false);

  // 提交后工作区变干净，收掉按钮的忙碌状态；加个兜底定时器防止被外部改干净时按钮卡住。
  useEffect(() => {
    if (status) {
      if (!status.clean) {
        wasDirty.current = true;
        return;
      }
      if (wasDirty.current) {
        wasDirty.current = false;
        setBusy(false);
        setShowAll(false);
      }
    }
    if (!busy) return;
    const timer = setTimeout(() => setBusy(false), 5000);
    return () => clearTimeout(timer);
  }, [status, busy]);

  async function save() {
    if (busy || !status) return;
    setBusy(true);
    setError(null);
    try {
      const paths = status.files.map((f) => f.path);
      const staged = await api.stage(repo, paths);
      if (staged.ok === false) {
        setError(plainError(staged, '没能暂存这些修改，请再试一次。'));
        setBusy(false);
        refresh();
        return;
      }
      const subject = message.trim() || autoCommitMessage();
      await api.commit(repo, { message: subject });
      setSaved({ subject, at: new Date().toISOString() });
      setMessage('');
      setBusy(false);
      refresh();
    } catch (err) {
      setError(plainError(err, '没能保存，请再试一次。'));
      setBusy(false);
      refresh();
    }
  }

  if (!status) {
    return (
      <div className="sm-loading">
        <Loader2 size={14} className="sm-spin" /> 正在查看修改…
      </div>
    );
  }

  if (status.clean) {
    const last = saved ? { subject: saved.subject, date: saved.at } : info.lastCommit;
    return (
      <div className="sm-now sm-now--clean" aria-live="polite">
        {info.isEmpty ? (
          <span className="sm-now__hint">这个项目还是空的。</span>
        ) : (
          <>
            <span className="sm-now__ok">
              <Check size={14} strokeWidth={2.5} /> {saved ? '已保存' : '没有未保存的修改'}
            </span>
            {last && (
              <>
                <span className="sm-now__last">{saved ? '刚才保存了：' : ''}{last.subject}</span>
                <span className="sm-now__time">{relTime(last.date)}</span>
              </>
            )}
          </>
        )}
      </div>
    );
  }

  const files = status.files;
  const visible = showAll ? files : files.slice(0, 6);
  const rest = files.length - visible.length;

  return (
    <section className="sm-now" aria-label="保存修改">
      <div className="sm-now__head">
        <span className="sm-now__title">
          <span className="sm-dot" /> {files.length} 个文件有修改
        </span>
        <button type="button" className="sm-textbtn" onClick={() => openPro('working')}>
          逐文件查看
        </button>
      </div>

      <ul className="sm-files">
        {visible.map((f) => {
          const st = filePlainStatus(f);
          const dir = fileDir(f.path);
          return (
            <li key={f.path} className="sm-file">
              <span className={`sm-file__mark sm-file__mark--${st.tone}`}>{st.label}</span>
              <span className="sm-file__name">{fileBase(f.path)}</span>
              {dir && <span className="sm-file__dir">{dir}</span>}
            </li>
          );
        })}
      </ul>
      {(rest > 0 || (showAll && files.length > 6)) && (
        <button type="button" className="sm-textbtn sm-files__more" onClick={() => setShowAll((v) => !v)}>
          {showAll ? '收起' : `展开其余 ${rest} 个`}
        </button>
      )}

      <div className="sm-save">
        <input
          id="sm-save-message"
          className="sm-input"
          type="text"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save();
            }
          }}
          placeholder="这次改了什么？（选填）"
          aria-label="这次改了什么"
          disabled={busy}
          autoComplete="off"
        />
        <button type="button" className="sm-btn sm-btn--primary sm-save__btn" onClick={() => void save()} disabled={busy}>
          {busy ? <Loader2 size={14} className="sm-spin" /> : null}
          {busy ? '保存中' : '保存'}
        </button>
      </div>

      {error && <SmError error={error} onDismiss={() => setError(null)} />}
    </section>
  );
}
