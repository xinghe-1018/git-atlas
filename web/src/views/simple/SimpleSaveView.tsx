import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileMinus2, FilePlus2, FileText, FileWarning, RefreshCw, Save } from 'lucide-react';
import { api } from '../../api';
import { Spinner } from '../../components/ui';
import { fileBase, fileDir, relTime } from '../../lib/format';
import { SmError } from './SmError';
import { filePlainStatus, plainError, type PlainError, type SimpleViewProps } from './shared';

export function SimpleSaveView({ repo, info, status, refresh, goTab }: SimpleViewProps) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);
  const [saved, setSaved] = useState<{ subject: string; at: string } | null>(null);

  const files = status?.files ?? [];
  const total = status?.counts.total ?? files.length;
  const conflictCount = status?.counts.conflicted ?? 0;
  const clean = status?.clean ?? true;

  useEffect(() => {
    if (clean && saved) setError(null);
  }, [clean, saved]);

  const submit = async () => {
    if (busy) return;
    const msg = message.trim();
    if (!msg) { setError({ title: '请先写一句「这次改了什么？」' }); return; }
    if (conflictCount > 0) { goTab('conflicts'); return; }
    setBusy(true);
    setError(null);
    try {
      const paths = files.map((f) => f.path);
      const staged = await api.stage(repo, paths);
      if (staged.ok === false) {
        setError(plainError({ message: staged.message || staged.output || '' }, '还没有准备好保存，请再试一次。'));
        refresh();
        return;
      }
      const res = await api.commit(repo, { message: msg });
      setSaved({ subject: res.subject || msg, at: new Date().toISOString() });
      setMessage('');
      refresh();
    } catch (e) {
      setError(plainError(e, '保存没有成功，请再试一次。'));
      refresh();
    } finally {
      setBusy(false);
    }
  };

  if (clean) {
    return (
      <div className="sm-page">
        <section className="sm-card sm-done" aria-live="polite">
          <div className={'sm-done__badge' + (saved ? ' is-fresh' : '')}>
            <CheckCircle2 size={56} strokeWidth={1.8} />
          </div>
          <h1 className="sm-title sm-title--center">{saved ? '保存好了！' : '现在没有新修改'}</h1>
          {saved ? (
            <p className="sm-done__last">刚才保存了：{saved.subject}</p>
          ) : info.lastCommit ? (
            <p className="sm-done__last">上次保存：{info.lastCommit.subject}</p>
          ) : null}
          {info.lastCommit && (
            <p className="sm-done__time">{relTime(info.lastCommit.date)}</p>
          )}
          {info.isEmpty && !saved && (
            <div className="sm-empty-note">
              <p>这个项目还是空的。</p>
              <p>把文件放进项目文件夹，再回来点右上角的「刷新」。</p>
            </div>
          )}
          <div className="sm-done__actions">
            {!info.isEmpty && (
              <button type="button" className="sm-btn sm-btn--secondary" onClick={() => goTab('history')}>
                看看历史记录
              </button>
            )}
            {info.isEmpty && (
              <button type="button" className="sm-btn sm-btn--secondary" onClick={() => refresh()}>
                <RefreshCw size={22} /> 刷新
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }

  const conflictMode = conflictCount > 0;
  const nonConflictCount = total - conflictCount;

  return (
    <div className="sm-page">
      {conflictMode ? (
        <section className="sm-card">
          <div className="sm-alert sm-alert--conflict">
            <AlertTriangle size={30} />
            <div>
              <h1 className="sm-title">有 {conflictCount} 个文件冲突了</h1>
            </div>
          </div>
          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" onClick={() => goTab('conflicts')}>
            去解决冲突
          </button>
        </section>
      ) : (
        <section className="sm-card">
          <h1 className="sm-title">有 {nonConflictCount} 个文件改过了，还没保存</h1>

          <ul className="sm-file-list" aria-label="改过的文件">
            {files.map((f) => {
              const st = filePlainStatus(f);
              const Icon = st.label === '新文件' ? FilePlus2 : st.label === '删除了' ? FileMinus2 : st.label === '有冲突' ? FileWarning : FileText;
              const dir = fileDir(f.origPath || f.path);
              const name = f.origPath ? fileBase(f.origPath) + ' → ' + fileBase(f.path) : fileBase(f.path);
              return (
                <li key={f.path} className="sm-file-row">
                  <span className={'sm-file-row__icon sm-file-row__icon--' + st.tone}><Icon size={26} /></span>
                  <span className="sm-file-row__body">
                    <span className="sm-file-row__name">{name}</span>
                    {dir && <span className="sm-file-row__dir">{dir}</span>}
                  </span>
                  <span className={'sm-file-tag sm-file-tag--' + st.tone}>{st.label}</span>
                </li>
              );
            })}
          </ul>

          <div className="sm-form">
            <label className="sm-label sm-label--lg" htmlFor="sm-save-message">这次改了什么？</label>
            <textarea
              id="sm-save-message"
              className="sm-textarea"
              rows={3}
              value={message}
              maxLength={500}
              placeholder="例如：改了首页的文字"
              disabled={busy}
              onChange={(e) => { setMessage(e.target.value); if (error) setError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }}
            />
          </div>

          {error && <SmError error={error} />}

          <button type="button" className="sm-btn sm-btn--primary sm-btn--xl sm-btn--block" disabled={busy || !message.trim()} onClick={() => void submit()}>
            {busy ? <><Spinner size={24} /> 正在保存…</> : <><Save size={26} /> 保存修改</>}
          </button>
        </section>
      )}
    </div>
  );
}
