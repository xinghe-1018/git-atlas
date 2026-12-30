import { useEffect, useState } from 'react';
import {
  FolderOpen, Keyboard, Loader as LoaderIcon, Moon, Palette, PenLine, Settings2, ShieldCheck, Sun, UserRound,
} from 'lucide-react';
import type { RepoInfo } from '@shared/types';
import { api, errorDetail, errorText, type IdentityInfo, type SigningInfo } from '../api';
import { Modal } from './Modal';
import { Spinner } from './ui';
import { useToast } from './Toast';
import { ErrorNextSteps } from './ErrorNextSteps';
import {
  OPEN_SETTINGS_EVENT, getSettings, saveSettings, onSettingsChange, openShortcuts, type AppSettings,
} from '../lib/settings';

export type SettingsSection = 'identity' | 'signing' | 'appearance' | 'general';

const SECTIONS: { key: SettingsSection; label: string; icon: typeof UserRound }[] = [
  { key: 'identity', label: '身份', icon: UserRound },
  { key: 'signing', label: '签名', icon: ShieldCheck },
  { key: 'appearance', label: '外观', icon: Palette },
  { key: 'general', label: '通用', icon: Settings2 },
];

function isSection(v: unknown): v is SettingsSection {
  return v === 'identity' || v === 'signing' || v === 'appearance' || v === 'general';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readThemeChoice(): 'dark' | 'light' {
  try {
    const saved = localStorage.getItem('gitatlas.theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* ignore */ }
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function readModeChoice(): 'simple' | 'pro' {
  try {
    const saved = localStorage.getItem('gitatlas.mode');
    if (saved === 'pro' || saved === 'simple') return saved;
  } catch { /* ignore */ }
  return document.documentElement.dataset.mode === 'pro' ? 'pro' : 'simple';
}

export interface SettingsModalProps {
  open: boolean;
  repo: string | null;
  info?: RepoInfo | null;
  section?: string;
  onClose: () => void;
  onRefresh?: () => void;
}

export function SettingsModal(props: SettingsModalProps) {
  if (!props.open) return null;
  return <SettingsDialog {...props} />;
}

function SettingsDialog({ repo, info, section, onClose, onRefresh }: SettingsModalProps) {
  const toast = useToast();
  const [tab, setTab] = useState<SettingsSection>(() =>
    isSection(section) ? section : repo ? 'identity' : 'appearance',
  );

  useEffect(() => {
    if (isSection(section)) setTab(section);
  }, [section]);

  // ---- 身份 ----
  const [ident, setIdent] = useState<IdentityInfo | null>(null);
  const [identLoading, setIdentLoading] = useState(false);
  const [identLoadError, setIdentLoadError] = useState<unknown>(null);
  const [identReloadKey, setIdentReloadKey] = useState(0);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [identGlobal, setIdentGlobal] = useState(false);
  const [identSaving, setIdentSaving] = useState(false);
  const [identFormError, setIdentFormError] = useState<string | null>(null);

  useEffect(() => {
    if (tab !== 'identity' || !repo) return;
    let cancelled = false;
    setIdentLoading(true);
    setIdentLoadError(null);
    (async () => {
      try {
        const res = await api.identity(repo);
        if (cancelled) return;
        setIdent(res);
        // 仓库值优先；仓库未设置时直接用生效值（全局）填入，方便修改后保存到本仓库。
        setName(res.repo.name || res.effective.name || res.global.name || '');
        setEmail(res.repo.email || res.effective.email || res.global.email || '');
        setIdentGlobal(false);
        setIdentFormError(null);
      } catch (e) {
        if (!cancelled) setIdentLoadError(e);
      } finally {
        if (!cancelled) setIdentLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [tab, repo, identReloadKey]);

  const saveIdentity = async () => {
    if (!repo || identSaving) return;
    setIdentFormError(null);
    const n = name.trim();
    const e = email.trim();
    if (!n) { setIdentFormError('请输入姓名。'); return; }
    if (!e) { setIdentFormError('请输入邮箱。'); return; }
    if (!EMAIL_RE.test(e)) { setIdentFormError('邮箱格式不正确，例如 you@example.com。'); return; }
    setIdentSaving(true);
    try {
      const res = await api.setIdentity(repo, { name: n, email: e, global: identGlobal });
      setIdent(res);
      toast.success(identGlobal ? '身份已保存到全局 Git 配置' : '项目身份已保存');
      onRefresh?.();
    } catch (err) {
      const msg = errorDetail(err) || errorText(err);
      setIdentFormError(msg);
      toast.error('保存身份失败', msg);
    } finally {
      setIdentSaving(false);
    }
  };

  // ---- 签名 ----
  const [signing, setSigning] = useState<SigningInfo | null>(null);
  const [signLoading, setSignLoading] = useState(false);
  const [signLoadError, setSignLoadError] = useState<unknown>(null);
  const [signReloadKey, setSignReloadKey] = useState(0);
  const [signEnabled, setSignEnabled] = useState(false);
  const [signKey, setSignKey] = useState('');
  const [signFormat, setSignFormat] = useState<'openpgp' | 'ssh'>('openpgp');
  const [signSaving, setSignSaving] = useState(false);
  const [signFormError, setSignFormError] = useState<string | null>(null);

  useEffect(() => {
    if (tab !== 'signing' || !repo) return;
    let cancelled = false;
    setSignLoading(true);
    setSignLoadError(null);
    (async () => {
      try {
        const res = await api.signing(repo);
        if (cancelled) return;
        setSigning(res);
        setSignEnabled(Boolean(res.enabled));
        setSignKey(res.key || '');
        setSignFormat(res.format === 'ssh' ? 'ssh' : 'openpgp');
        setSignFormError(null);
      } catch (e) {
        if (!cancelled) setSignLoadError(e);
      } finally {
        if (!cancelled) setSignLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [tab, repo, signReloadKey]);

  const saveSigning = async () => {
    if (!repo || signSaving) return;
    setSignFormError(null);
    setSignSaving(true);
    try {
      const res = await api.setSigning(repo, { enabled: signEnabled, key: signKey.trim(), format: signFormat });
      setSigning(res);
      setSignEnabled(Boolean(res.enabled));
      setSignKey(res.key || '');
      setSignFormat(res.format === 'ssh' ? 'ssh' : 'openpgp');
      toast.success('签名设置已保存');
      onRefresh?.();
    } catch (err) {
      const msg = errorDetail(err) || errorText(err);
      setSignFormError(msg);
      toast.error('保存签名设置失败', msg);
    } finally {
      setSignSaving(false);
    }
  };

  // ---- 外观 ----
  const [themeChoice, setThemeChoice] = useState<'dark' | 'light'>(readThemeChoice);
  const [modeChoice, setModeChoice] = useState<'simple' | 'pro'>(readModeChoice);

  useEffect(() => {
    const onTheme = (e: Event) => {
      const t = e instanceof CustomEvent ? (e.detail as { theme?: unknown } | null)?.theme : null;
      if (t === 'light' || t === 'dark') setThemeChoice(t);
    };
    const onMode = (e: Event) => {
      const m = e instanceof CustomEvent ? (e.detail as { mode?: unknown } | null)?.mode : null;
      if (m === 'simple' || m === 'pro') setModeChoice(m);
    };
    window.addEventListener('gitatlas:theme', onTheme);
    window.addEventListener('gitatlas:set-mode', onMode);
    return () => {
      window.removeEventListener('gitatlas:theme', onTheme);
      window.removeEventListener('gitatlas:set-mode', onMode);
    };
  }, []);

  const applyTheme = (next: 'dark' | 'light') => {
    setThemeChoice(next);
    try { localStorage.setItem('gitatlas.theme', next); } catch { /* ignore */ }
    document.documentElement.dataset.theme = next;
    try { window.dispatchEvent(new CustomEvent('gitatlas:theme', { detail: { theme: next } })); } catch { /* ignore */ }
  };

  const applyMode = (next: 'simple' | 'pro') => {
    setModeChoice(next);
    try { localStorage.setItem('gitatlas.mode', next); } catch { /* ignore */ }
    document.documentElement.dataset.mode = next;
    try { window.dispatchEvent(new CustomEvent('gitatlas:set-mode', { detail: { mode: next } })); } catch { /* ignore */ }
  };

  // ---- 通用 ----
  const [settings, setSettings] = useState<AppSettings>(() => getSettings());
  useEffect(() => onSettingsChange(setSettings), []);
  const patchSettings = (patch: Partial<AppSettings>) => { setSettings(saveSettings(patch)); };
  const openRepoDir = async () => {
    if (!repo) return;
    try {
      await api.openExternal(repo, undefined, 'explorer');
    } catch (e) {
      toast.error('无法打开资源管理器', errorDetail(e) || errorText(e));
    }
  };

  const isFormTab = tab === 'identity' || tab === 'signing';
  const formBusy = tab === 'identity' ? identSaving : signSaving;
  const formDisabled = !repo || formBusy ||
    (tab === 'identity' ? (identLoading || Boolean(identLoadError)) : (signLoading || Boolean(signLoadError)));
  const saveActive = () => {
    if (!repo || formDisabled) return;
    if (tab === 'identity') void saveIdentity();
    else if (tab === 'signing') void saveSigning();
  };

  const footer = isFormTab ? (
    <>
      <span className="spacer" />
      <button type="button" className="btn" onClick={onClose}>{repo ? '取消' : '关闭'}</button>
      <button type="button" className="btn btn--primary" onClick={saveActive} disabled={formDisabled} aria-label="保存设置">
        {formBusy && <LoaderIcon size={14} className="spin" aria-hidden="true" />}
        {formBusy ? '保存中…' : '保存'}
      </button>
    </>
  ) : (
    <>
      <span className="spacer" />
      <button type="button" className="btn" onClick={onClose}>关闭</button>
    </>
  );

  const minutesOptions = [1, 5, 10, 15, 30];
  if (!minutesOptions.includes(settings.fetchMinutes)) minutesOptions.push(settings.fetchMinutes);
  minutesOptions.sort((a, b) => a - b);

  return (
    <Modal title={<><Settings2 size={16} /> 设置</>} onClose={onClose} size="wide" footer={footer}>
      <div className="settings">
        <div className="settings-tabs" role="tablist" aria-label="设置分类">
          {SECTIONS.map((s) => {
            const Icon = s.icon;
            return (
              <button
                key={s.key}
                type="button"
                role="tab"
                id={'settings-tab-' + s.key}
                aria-selected={tab === s.key}
                aria-controls={'settings-panel-' + s.key}
                className={'settings-tab' + (tab === s.key ? ' is-active' : '')}
                onClick={() => setTab(s.key)}
              >
                <Icon size={14} aria-hidden="true" /> {s.label}
              </button>
            );
          })}
        </div>

        <div className="settings-panel" role="tabpanel" id={'settings-panel-' + tab} aria-labelledby={'settings-tab-' + tab}>
          {tab === 'identity' && (
            !repo ? (
              <div className="settings-norepo">请先打开一个项目，再设置提交身份。</div>
            ) : identLoading ? (
              <div className="center-load"><Spinner size={14} /> 正在读取身份…</div>
            ) : Boolean(identLoadError) ? (
              <ErrorNextSteps error={identLoadError} repo={repo} onRetry={() => setIdentReloadKey((k) => k + 1)} compact />
            ) : (
              <div className="settings-form">
                {info && <div className="settings-context small muted">当前项目：<b>{info.name}</b></div>}
                <div className="field">
                  <label className="field__label" htmlFor="settings-ident-name">提交时的姓名（user.name）</label>
                  <input
                    id="settings-ident-name"
                    className="input"
                    type="text"
                    value={name}
                    onChange={(e) => { setName(e.target.value); setIdentFormError(null); }}
                    placeholder="例如 Zhang San"
                    autoComplete="name"
                    disabled={identSaving}
                  />
                </div>
                <div className="field">
                  <label className="field__label" htmlFor="settings-ident-email">提交时的邮箱（user.email）</label>
                  <input
                    id="settings-ident-email"
                    className="input"
                    type="email"
                    value={email}
                    onChange={(e) => { setEmail(e.target.value); setIdentFormError(null); }}
                    placeholder="you@example.com"
                    autoComplete="email"
                    spellCheck={false}
                    disabled={identSaving}
                    aria-invalid={identFormError ? true : undefined}
                  />
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={identGlobal}
                    onChange={(e) => setIdentGlobal(e.target.checked)}
                    disabled={identSaving}
                  />
                  应用到所有项目（全局）
                </label>
                {ident && !ident.complete && (
                  <div className="settings-hint small muted">当前身份还不完整：提交前需要同时设置姓名和邮箱。</div>
                )}
                {identFormError && <div className="settings-error" role="alert">{identFormError}</div>}
              </div>
            )
          )}

          {tab === 'signing' && (
            !repo ? (
              <div className="settings-norepo">请先打开一个项目，再配置提交签名。</div>
            ) : signLoading ? (
              <div className="center-load"><Spinner size={14} /> 正在读取签名设置…</div>
            ) : Boolean(signLoadError) ? (
              <ErrorNextSteps error={signLoadError} repo={repo} onRetry={() => setSignReloadKey((k) => k + 1)} compact />
            ) : (
              <div className="settings-form">
                {info && <div className="settings-context small muted">当前项目：<b>{info.name}</b></div>}
                <div className="row-between">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={signEnabled}
                      onChange={(e) => { setSignEnabled(e.target.checked); setSignFormError(null); }}
                      disabled={signSaving}
                    />
                    提交与附注标签时签名
                  </label>
                  <span className={'badge ' + (signing?.configured ? 'badge--green' : 'badge--muted')}>
                    {signing?.configured ? '已配置' : '未配置'}
                  </span>
                </div>
                <div className="field">
                  <label className="field__label" htmlFor="settings-sign-key">密钥（GPG key id / SSH 公钥路径）</label>
                  <input
                    id="settings-sign-key"
                    className="input input--mono"
                    type="text"
                    value={signKey}
                    onChange={(e) => { setSignKey(e.target.value); setSignFormError(null); }}
                    placeholder="例如 ABCD1234 或 ~/.ssh/id_ed25519.pub"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={signSaving}
                  />
                </div>
                <div className="field">
                  <label className="field__label" htmlFor="settings-sign-format">签名格式</label>
                  <select
                    id="settings-sign-format"
                    className="select"
                    value={signFormat}
                    onChange={(e) => setSignFormat(e.target.value === 'ssh' ? 'ssh' : 'openpgp')}
                    disabled={signSaving}
                  >
                    <option value="openpgp">OpenPGP</option>
                    <option value="ssh">SSH</option>
                  </select>
                </div>
                {signFormError && <div className="settings-error" role="alert">{signFormError}</div>}
              </div>
            )
          )}

          {tab === 'appearance' && (
            <div className="settings-form">
              <div className="settings-group">
                <div className="settings-group__title">主题</div>
                <div className="settings-choices" role="group" aria-label="主题">
                  <button
                    type="button"
                    className={'settings-choice' + (themeChoice === 'dark' ? ' is-active' : '')}
                    aria-pressed={themeChoice === 'dark'}
                    onClick={() => applyTheme('dark')}
                  >
                    <Moon size={14} aria-hidden="true" /> 深色
                  </button>
                  <button
                    type="button"
                    className={'settings-choice' + (themeChoice === 'light' ? ' is-active' : '')}
                    aria-pressed={themeChoice === 'light'}
                    onClick={() => applyTheme('light')}
                  >
                    <Sun size={14} aria-hidden="true" /> 浅色
                  </button>
                </div>
              </div>
              <div className="settings-group">
                <div className="settings-group__title">模式</div>
                <div className="settings-choices" role="group" aria-label="模式">
                  <button
                    type="button"
                    className={'settings-choice' + (modeChoice === 'simple' ? ' is-active' : '')}
                    aria-pressed={modeChoice === 'simple'}
                    onClick={() => applyMode('simple')}
                  >
                    <PenLine size={14} aria-hidden="true" /> 极简
                  </button>
                  <button
                    type="button"
                    className={'settings-choice' + (modeChoice === 'pro' ? ' is-active' : '')}
                    aria-pressed={modeChoice === 'pro'}
                    onClick={() => applyMode('pro')}
                  >
                    <Settings2 size={14} aria-hidden="true" /> 专业
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'general' && (
            <div className="settings-form">
              <div className="settings-row">
                <div className="settings-row__main">
                  <div className="settings-row__title">自动检查远端更新</div>
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={settings.autoFetch}
                    onChange={(e) => patchSettings({ autoFetch: e.target.checked })}
                    aria-label="自动检查远端更新"
                  />
                </label>
              </div>
              <div className="settings-row">
                <div className="settings-row__main">
                  <div className="settings-row__title">检查间隔</div>
                </div>
                <select
                  className="select settings-select"
                  value={settings.fetchMinutes}
                  onChange={(e) => patchSettings({ fetchMinutes: Number(e.target.value) })}
                  disabled={!settings.autoFetch}
                  aria-label="自动检查间隔"
                >
                  {minutesOptions.map((m) => <option key={m} value={m}>{m} 分钟</option>)}
                </select>
              </div>
              <div className="settings-row">
                <div className="settings-row__main">
                  <div className="settings-row__title">欢迎页显示项目状态</div>
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={settings.welcomeStatus}
                    onChange={(e) => patchSettings({ welcomeStatus: e.target.checked })}
                    aria-label="欢迎页显示项目状态"
                  />
                </label>
              </div>
              <div className="settings-actions">
                {repo && (
                  <button type="button" className="btn btn--sm" onClick={() => void openRepoDir()}>
                    <FolderOpen size={13} aria-hidden="true" /> 在资源管理器中打开仓库
                  </button>
                )}
                <button type="button" className="btn btn--sm" onClick={() => openShortcuts()}>
                  <Keyboard size={13} aria-hidden="true" /> 查看快捷键
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function SettingsHost({ repo, info, onRefresh }: { repo: string | null; info?: RepoInfo | null; onRefresh?: () => void }) {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<SettingsSection | undefined>(undefined);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const raw = e instanceof CustomEvent ? (e.detail as { section?: unknown } | null)?.section : undefined;
      setSection(isSection(raw) ? raw : undefined);
      setOpen(true);
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, []);

  return (
    <SettingsModal
      open={open}
      repo={repo}
      info={info}
      section={section}
      onClose={() => setOpen(false)}
      onRefresh={onRefresh}
    />
  );
}
