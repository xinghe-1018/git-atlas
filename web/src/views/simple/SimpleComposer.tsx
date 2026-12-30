import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, CloudUpload, Loader2, Undo2 } from 'lucide-react';
import type { SavePushResult } from '@shared/types';
import { api } from '../../api';
import { useConfirm } from '../../components/Confirm';
import { fileBase, fileDir, relTime } from '../../lib/format';
import { openSettings } from '../../lib/settings';
import { SmError } from './SmError';
import { autoCommitMessage, filePlainStatus, plainError, type PlainError, type SimpleViewProps } from './shared';

interface SavedState {
  subject: string;
  at: string;
  sha?: string;
  headBefore?: string | null;
  undoAvailable: boolean;
  manualMessage: string;
}

type ComposerProps = SimpleViewProps & {
  draft: string;
  onDraftChange: (value: string) => void;
  onNotice?: (text: string, tone?: 'ok' | 'warn') => void;
};

function pushNeedsFetch(push: SavePushResult): boolean {
  if (push.skipped === 'BEHIND' || push.code === 'PUSH_REJECTED') return true;
  const raw = [push.message, push.detail, push.output].filter(Boolean).join(' ');
  return /rejected|non-fast-forward|fetch first|behind/i.test(raw);
}

/** 保存修改：一次请求完成暂存+提交；Enter 只保存到本地，上传是显式次要动作。 */
export function SimpleComposer({ repo, info, status, refresh, openPro, draft, onDraftChange, onNotice }: ComposerProps) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState<'save' | 'push' | null>(null);
  const busyRef = useRef(false);
  const [undoing, setUndoing] = useState(false);
  const undoingRef = useRef(false);
  const [error, setError] = useState<PlainError | null>(null);
  const [saved, setSaved] = useState<SavedState | null>(null);
  const [showAll, setShowAll] = useState(false);
  const seenSavedHeadRef = useRef<string | null>(null);
  const currentSaved = saved && saved.sha === info.headSha ? saved : null;

  // 切换分支、拉取合并或外部提交都会移动 HEAD；上一次保存的提示与撤销只对当时的 HEAD 有效。
  // 保存后父级 info/status 刷新有延迟：先等 headSha 追上保存的 SHA，见过之后再移动才清掉提示。
  useEffect(() => {
    if (!saved?.sha) { seenSavedHeadRef.current = null; return; }
    if (info.headSha === saved.sha) { seenSavedHeadRef.current = saved.sha; return; }
    // 保存后父级快照到达前，headSha 仍是保存前的 headBefore：这是过渡态，不能清掉提示。
    if (saved.headBefore !== undefined && info.headSha === saved.headBefore && seenSavedHeadRef.current !== saved.sha) return;
    seenSavedHeadRef.current = null;
    setSaved(null);
  }, [info.headSha, saved]);

  async function save(withPush: boolean) {
    if (busyRef.current || !status) return;
    const manual = draft.trim();
    const usedMessage = manual || autoCommitMessage();
    busyRef.current = true;
    setBusy(withPush ? 'push' : 'save');
    setError(null);
    try {
      const res = await api.save({ repo, message: manual || undefined, push: withPush });
      if (res.created) {
        const commit = res.commit;
        setSaved({
          subject: commit?.subject || usedMessage,
          at: new Date().toISOString(),
          sha: commit?.sha,
          headBefore: commit?.headBefore,
          undoAvailable: !!commit?.undo?.available,
          manualMessage: manual,
        });
        onDraftChange('');
        setShowAll(false);
      }
      if (withPush) {
        const push = res.push;
        if (push?.ok) {
          onNotice?.(res.created ? '已经保存并上传到网上了。' : '已经上传到网上了。');
        } else {
          const failedPush: SavePushResult = push ?? { attempted: true, ok: false, code: 'PUSH_FAILED' };
          const detail = plainError(failedPush, '没能上传，请再试一次。');
          if (pushNeedsFetch(failedPush)) {
            const upstreamRemote = info.upstream ? info.upstream.split('/')[0] : null;
            const remote = upstreamRemote && info.remotes.some((r) => r.name === upstreamRemote)
              ? upstreamRemote
              : (info.remotes.find((r) => r.name === 'origin')?.name ?? info.remotes[0]?.name);
            try { await api.fetchRemote(repo, remote, false); } catch { /* 保留原始上传错误 */ }
          }
          onNotice?.(res.created ? `已保存到电脑，但还没上传：${detail.title}` : `没能上传：${detail.title}`, 'warn');
          setError(detail);
        }
      } else if (!res.created) {
        onNotice?.('没有要保存的修改。');
      }
      refresh();
    } catch (err) {
      setError(plainError(err, '没能保存，请再试一次。'));
      refresh();
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  async function undo() {
    if (undoingRef.current || !saved?.sha || !saved.undoAvailable || info.headSha !== saved.sha) return;
    const target = saved;
    const sha = target.sha;
    if (!sha) return;
    const ok = await confirm({
      title: '撤销这次保存？',
      message: '这次保存会从历史里撤回，改动回到未保存，文件内容不会丢。',
      confirmLabel: '撤销保存',
      cancelLabel: '取消',
      danger: true,
    });
    if (!ok) return;
    undoingRef.current = true;
    setUndoing(true);
    setError(null);
    try {
      await api.undoSave({ repo, sha });
      setSaved(null);
      onDraftChange(target.manualMessage);
      onNotice?.('已撤销这次保存，改动回到未保存。');
      refresh();
    } catch (err) {
      setError(plainError(err, '没能撤销这次保存，请再试一次。'));
      refresh();
    } finally {
      undoingRef.current = false;
      setUndoing(false);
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
    const last = currentSaved ? { subject: currentSaved.subject, date: currentSaved.at } : info.lastCommit;
    return (
      <div className="sm-saved">
        <div className="sm-now sm-now--clean" aria-live="polite">
          {info.isEmpty ? (
            <span className="sm-now__hint">这个项目还是空的。</span>
          ) : (
            <>
              <span className="sm-now__ok">
                <Check size={14} strokeWidth={2.5} /> {currentSaved ? '已保存' : '没有未保存的修改'}
              </span>
              {last && (
                <>
                  <span className="sm-now__last">{currentSaved ? '刚才保存了：' : ''}{last.subject}</span>
                  {currentSaved?.undoAvailable && currentSaved.sha && info.headSha === currentSaved.sha && (
                    <button
                      type="button"
                      className="sm-textbtn sm-now__undo"
                      onClick={() => void undo()}
                      disabled={undoing}
                    >
                      {undoing ? <Loader2 size={12} className="sm-spin" /> : <Undo2 size={12} aria-hidden="true" />}
                      {undoing ? '撤销中' : '撤销这次保存'}
                    </button>
                  )}
                  <span className="sm-now__time">{relTime(last.date)}</span>
                </>
              )}
            </>
          )}
        </div>
        {error && (
          <SmError
            error={error}
            onDismiss={() => setError(null)}
            repo={repo}
            onDone={refresh}
            onOpenRemotes={() => openPro('remotes')}
          />
        )}
      </div>
    );
  }

  const canPush = info.remotes.length > 0 && (info.behind || 0) === 0 && !info.operation;
  const identityMissing = !info.user.name || !info.user.email;
  const files = status.files;
  const visible = showAll ? files : files.slice(0, 6);
  const rest = files.length - visible.length;

  return (
    <section className="sm-now" aria-label="保存修改">
      {identityMissing && (
        <div className="sm-identity-hint" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>还没有设置姓名和邮箱</span>
          <button type="button" className="sm-btn sm-btn--primary sm-btn--sm" onClick={() => openSettings('identity')}>
            设置姓名邮箱
          </button>
        </div>
      )}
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
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save(false);
            }
          }}
          placeholder="这次改了什么？（选填）"
          aria-label="这次改了什么"
          disabled={busy !== null}
          autoComplete="off"
        />
        <button type="button" className="sm-btn sm-btn--primary sm-save__btn" onClick={() => void save(false)} disabled={busy !== null}>
          {busy === 'save' ? <Loader2 size={14} className="sm-spin" /> : null}
          {busy === 'save' ? '保存中' : '保存'}
        </button>
        {canPush && (
          <button
            type="button"
            className="sm-btn sm-btn--secondary sm-save__btn sm-save__push"
            onClick={() => void save(true)}
            disabled={busy !== null}
            title="保存到电脑，同时上传到网上"
          >
            {busy === 'push' ? <Loader2 size={14} className="sm-spin" /> : <CloudUpload size={14} aria-hidden="true" />}
            {busy === 'push' ? '上传中' : '保存并上传'}
          </button>
        )}
      </div>

      {error && (
        <SmError
          error={error}
          onDismiss={() => setError(null)}
          repo={repo}
          onDone={refresh}
          onOpenRemotes={() => openPro('remotes')}
        />
      )}
    </section>
  );
}
