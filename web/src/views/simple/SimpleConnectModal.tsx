import { useState } from 'react';
import { CloudUpload, Loader2 } from 'lucide-react';
import { api } from '../../api';
import { Modal } from '../../components/Modal';
import { SmError } from './SmError';
import { plainError, type PlainError } from './shared';

interface Props {
  repo: string;
  branch: string;
  onClose: () => void;
  refresh: () => void;
  onDone: (text: string) => void;
}

/** 还没有远端时：填地址，连上并上传当前分支。 */
export function SimpleConnectModal({ repo, branch, onClose, refresh, onDone }: Props) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainError | null>(null);

  async function submit() {
    if (busy) return;
    const value = url.trim();
    if (!value) {
      setError({ title: '请先填写地址。' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const added = await api.addRemote(repo, 'origin', value);
      if (added.ok === false) {
        setError(plainError(added, '没能连接上，请检查地址。'));
        setBusy(false);
        return;
      }
      const pushed = await api.push(repo, {
        remote: 'origin',
        branch,
        setUpstream: true,
        forceWithLease: false,
        tags: false,
      });
      if (pushed.ok === false) {
        setError(plainError(pushed, '已经记下地址，但上传没有成功，请再试一次。'));
        refresh();
        setBusy(false);
        return;
      }
      refresh();
      onDone('已经上传到网上了。');
      onClose();
    } catch (err) {
      setError(plainError(err, '没能上传，请再试一次。'));
      refresh();
      setBusy(false);
    }
  }

  return (
    <Modal
      title="上传到网上"
      icon={<CloudUpload size={16} />}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
            {busy && <Loader2 size={13} className="sm-spin" />}
            {busy ? '正在上传…' : '连接并上传'}
          </button>
        </>
      }
    >
      <div className="sm-connect">
        <label className="sm-field">
          <span className="sm-field__label">网上保存位置的地址</span>
          <input
            id="sm-remote-url"
            className="sm-input"
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder="https://… 或 git@…"
            spellCheck={false}
            autoFocus
            disabled={busy}
          />
        </label>
        {error && <SmError error={error} onDismiss={() => setError(null)} />}
      </div>
    </Modal>
  );
}
