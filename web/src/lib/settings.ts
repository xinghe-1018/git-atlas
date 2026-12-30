export interface AppSettings {
  /** 定时在后台检查远端更新（静默 fetch，不自动合并/推送）。 */
  autoFetch: boolean;
  /** 自动检查间隔（分钟）。 */
  fetchMinutes: number;
  /** 欢迎页打开时自动扫描本机仓库。 */
  welcomeStatus: boolean;
}

const KEY = 'gitatlas.settings';
const EVENT = 'gitatlas:settings';
export const DEFAULT_SETTINGS: AppSettings = { autoFetch: true, fetchMinutes: 5, welcomeStatus: true };

export function getSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const minutes = Number(parsed.fetchMinutes);
    return {
      autoFetch: parsed.autoFetch !== false,
      fetchMinutes: Number.isFinite(minutes) && minutes >= 1 ? Math.min(60, Math.round(minutes)) : DEFAULT_SETTINGS.fetchMinutes,
      welcomeStatus: parsed.welcomeStatus !== false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...getSettings(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent(EVENT, { detail: next })); } catch { /* ignore */ }
  return next;
}

export function onSettingsChange(cb: (s: AppSettings) => void): () => void {
  const handler = (e: Event) => {
    if (e instanceof CustomEvent) cb(e.detail as AppSettings);
    else cb(getSettings());
  };
  const storage = (e: StorageEvent) => { if (e.key === KEY) cb(getSettings()); };
  window.addEventListener(EVENT, handler);
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener(EVENT, handler);
    window.removeEventListener('storage', storage);
  };
}

/** 打开设置弹窗的全局入口（任意视图可触发，App/SimpleApp 挂载 SettingsModal）。 */
export const OPEN_SETTINGS_EVENT = 'gitatlas:open-settings';
export const OPEN_SHORTCUTS_EVENT = 'gitatlas:open-shortcuts';
export function openSettings(section?: 'identity' | 'signing' | 'appearance' | 'general'): void {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { section } }));
}
export function openShortcuts(): void {
  window.dispatchEvent(new CustomEvent(OPEN_SHORTCUTS_EVENT));
}
