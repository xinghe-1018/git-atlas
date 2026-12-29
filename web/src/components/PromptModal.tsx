import { useState, type ReactNode } from 'react';
import { Modal } from './Modal';
import { Spinner } from './ui';

export interface PromptModalProps {
  title: string;
  label?: string;
  placeholder?: string;
  initial?: string;
  confirmLabel?: string;
  danger?: boolean;
  hint?: ReactNode;
  multiline?: boolean;
  extra?: ReactNode;
  validate?: (v: string) => string | null;
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
}

export function PromptModal(props: PromptModalProps) {
  const { title, label, placeholder, initial = '', confirmLabel = '确定', danger, hint, multiline, extra, validate, onSubmit, onClose } = props;
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    const v = value.trim();
    if (validate) {
      const err = validate(v);
      if (err) { setError(err); return; }
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className={'btn ' + (danger ? 'btn--danger-solid' : 'btn--primary')} onClick={() => void submit()} disabled={busy}>
            {busy && <Spinner size={13} />} {confirmLabel}
          </button>
        </>
      }>
      <div className="form-col">
        {label && <label className="field__label" htmlFor="prompt-modal-input">{label}</label>}
        {multiline ? (
          <textarea id="prompt-modal-input" className="textarea" autoFocus placeholder={placeholder} value={value}
            onChange={(e) => { setValue(e.target.value); setError(null); }} disabled={busy} rows={5}
            onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
        ) : (
          <input id="prompt-modal-input" className="input" autoFocus placeholder={placeholder} value={value}
            onChange={(e) => { setValue(e.target.value); setError(null); }} disabled={busy}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
        )}
        {extra}
        {hint && <div className="field__hint">{hint}</div>}
        {error && <div className="warn-box warn-box--red" style={{ fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}
