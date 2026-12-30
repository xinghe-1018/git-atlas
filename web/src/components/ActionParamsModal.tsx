import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AlertTriangle, Loader2, Wrench } from 'lucide-react';
import { api, errorDetail, errorText, type ActionDef, type ActionParamDef } from '../api';
import { Modal } from './Modal';
import { useToast } from './Toast';

type FieldValue = string | boolean;
type FieldErrors = Record<string, string>;
interface SubmitError { message: string; detail?: string }

export interface ActionParamsModalProps {
  action: ActionDef;
  repo: string;
  onClose: () => void;
  onDone?: (action: ActionDef) => void;
}

/** 逗号或换行分隔的路径输入 → 去空、去重后的数组。 */
export function parsePathsInput(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of String(raw ?? '').split(/[,\n\r]+/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function initialValues(params: readonly ActionParamDef[]): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const p of params) {
    const type = p.type || 'string';
    if (type === 'boolean') {
      out[p.name] = p.default === true || p.default === 'true';
    } else if (type === 'paths') {
      out[p.name] = Array.isArray(p.default)
        ? p.default.map((v) => String(v)).join(', ')
        : (p.default == null ? '' : String(p.default));
    } else {
      out[p.name] = p.default == null ? '' : String(p.default);
    }
  }
  return out;
}

function validateFields(params: readonly ActionParamDef[], values: Record<string, FieldValue>): FieldErrors {
  const next: FieldErrors = {};
  for (const p of params) {
    const type = p.type || 'string';
    if (type === 'boolean') continue;
    const label = p.label || p.name;
    const raw = values[p.name];
    if (type === 'paths') {
      if (p.required && parsePathsInput(String(raw ?? '')).length === 0) next[p.name] = '请填写' + label;
      continue;
    }
    const text = String(raw ?? '').trim();
    if (type === 'number') {
      if (text === '') {
        if (p.required) next[p.name] = '请填写' + label;
      } else if (!Number.isFinite(Number(text))) {
        next[p.name] = '请输入数字';
      }
      continue;
    }
    if (p.required && text === '') next[p.name] = '请填写' + label;
  }
  return next;
}

function buildPayload(repo: string, params: readonly ActionParamDef[], values: Record<string, FieldValue>): Record<string, unknown> {
  const payload: Record<string, unknown> = { repo };
  for (const p of params) {
    const type = p.type || 'string';
    const raw = values[p.name];
    if (type === 'boolean') {
      payload[p.name] = raw === true;
      continue;
    }
    if (type === 'paths') {
      const paths = parsePathsInput(String(raw ?? ''));
      if (paths.length > 0) payload[p.name] = paths;
      continue;
    }
    const text = String(raw ?? '').trim();
    if (type === 'number') {
      if (text === '') continue;
      const num = Number(text);
      if (Number.isFinite(num)) payload[p.name] = num;
      continue;
    }
    if (text === '' && !p.required) continue;
    payload[p.name] = text;
  }
  return payload;
}

export function ActionParamsModal({ action, repo, onClose, onDone }: ActionParamsModalProps) {
  const params = action.params ?? [];
  const firstFieldName = params[0]?.name;
  const toast = useToast();
  const formId = useId();
  const [values, setValues] = useState<Record<string, FieldValue>>(() => initialValues(params));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<SubmitError | null>(null);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);

  const fieldId = (name: string) => formId + '-field-' + name.replace(/[^A-Za-z0-9_-]/g, '_');
  const errorId = (name: string) => fieldId(name) + '-error';

  const setValue = (name: string, value: FieldValue) => {
    setValues((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  };

  const submit = async () => {
    if (runningRef.current) return;
    const nextErrors = validateFields(params, values);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      const firstBad = params.find((p) => nextErrors[p.name]);
      if (firstBad) {
        const el = document.getElementById(fieldId(firstBad.name));
        if (el && typeof el.focus === 'function') el.focus();
      }
      return;
    }
    runningRef.current = true;
    setRunning(true);
    setSubmitError(null);
    try {
      await api.runAction(action.id, buildPayload(repo, params, values));
      runningRef.current = false;
      setRunning(false);
      toast.success('已完成：' + action.title);
      onDone?.(action);
    } catch (err) {
      runningRef.current = false;
      setRunning(false);
      setSubmitError({ message: errorText(err) || '操作失败', detail: errorDetail(err) });
    }
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submit();
  };

  // 焦点落在弹窗空白处或对话框本身时，Enter 也提交。
  const submitRef = useRef<() => void>(() => {});
  submitRef.current = () => { void submit(); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (target && typeof target.closest === 'function' && target.closest('button')) return;
      e.preventDefault();
      submitRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleFormKeyDown = (e: ReactKeyboardEvent<HTMLFormElement>) => {
    if (e.key !== 'Enter') return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === 'BUTTON') return;
    e.preventDefault();
    void submit();
  };

  const footer = (
    <>
      <button type='button' className='btn btn--sm' onClick={onClose} disabled={running}>取消</button>
      <button type='submit' form={formId} className='btn btn--sm btn--primary' disabled={running}>
        {running && <Loader2 size={13} className='qsw-spin' aria-hidden='true' />}
        {running ? '正在执行…' : '执行'}
      </button>
    </>
  );

  return (
    <Modal title={action.title} icon={<Wrench size={16} aria-hidden='true' />} onClose={onClose} footer={footer}>
      <form id={formId} className='aparam' onSubmit={handleSubmit} onKeyDown={handleFormKeyDown} noValidate>
        {params.length === 0 && <div className='aparam__empty'>此动作没有可填写的参数。</div>}
        {params.map((p) => {
          const type = p.type || 'string';
          const label = p.label || p.name;
          const error = errors[p.name];
          if (type === 'boolean') {
            return (
              <div key={p.name} className={'aparam__field aparam__field--check' + (error ? ' is-invalid' : '')}>
                <label className='aparam__check' htmlFor={fieldId(p.name)}>
                  <input
                    id={fieldId(p.name)}
                    type='checkbox'
                    checked={values[p.name] === true}
                    autoFocus={p.name === firstFieldName}
                    disabled={running}
                    onChange={(e) => setValue(p.name, e.target.checked)}
                  />
                  <span className='aparam__check-label'>
                    {label}
                    {p.required && <span className='aparam__req' aria-hidden='true'> *</span>}
                  </span>
                </label>
                {p.description && <div className='aparam__hint'>{p.description}</div>}
                {error && <div id={errorId(p.name)} className='aparam__error' role='alert'>{error}</div>}
              </div>
            );
          }
          const isPaths = type === 'paths';
          const isNumber = type === 'number';
          return (
            <div key={p.name} className={'aparam__field' + (error ? ' is-invalid' : '')}>
              <label className='aparam__label' htmlFor={fieldId(p.name)}>
                {label}
                {p.required && <span className='aparam__req' aria-hidden='true'> *</span>}
              </label>
              <input
                id={fieldId(p.name)}
                className={'input aparam__input' + (error ? ' is-invalid' : '') + (isPaths ? ' input--mono' : '')}
                type={isNumber ? 'number' : 'text'}
                autoFocus={p.name === firstFieldName}
                inputMode={isNumber ? 'decimal' : undefined}
                value={String(values[p.name] ?? '')}
                placeholder={isPaths ? '多个路径用逗号或换行分隔' : (p.description || undefined)}
                disabled={running}
                required={p.required || undefined}
                aria-required={p.required || undefined}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId(p.name) : undefined}
                onChange={(e) => setValue(p.name, e.target.value)}
              />
              {error && <div id={errorId(p.name)} className='aparam__error' role='alert'>{error}</div>}
            </div>
          );
        })}
        {submitError && (
          <div className='aparam__alert' role='alert'>
            <AlertTriangle size={15} className='aparam__alert-icon' aria-hidden='true' />
            <div className='aparam__alert-body'>
              <div className='aparam__alert-msg'>{submitError.message}</div>
              {submitError.detail && submitError.detail !== submitError.message && (
                <pre className='aparam__alert-detail'>{submitError.detail}</pre>
              )}
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}

export default ActionParamsModal;
