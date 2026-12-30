import { useEffect, useState } from 'react';
import { Keyboard } from 'lucide-react';
import { Modal } from './Modal';
import { OPEN_SHORTCUTS_EVENT } from '../lib/settings';

export interface ShortcutItem {
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

/** 仅列出实际可达的快捷键；不要在这里编造未实现的组合。 */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: '全局',
    items: [
      { keys: ['Ctrl+K'], label: '打开命令面板' },
      { keys: ['Ctrl+P'], label: '查找文件' },
      { keys: ['?'], label: '打开键盘快捷键' },
      { keys: ['Esc'], label: '关闭弹窗或面板' },
    ],
  },
  {
    title: '工作台',
    items: [
      { keys: ['Ctrl+Enter'], label: '提交说明框内提交' },
      { keys: ['Ctrl+S'], label: '在文件编辑弹窗中保存' },
    ],
  },
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function') {
    if (target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) return true;
  }
  return false;
}

function isShortcutKey(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key === '?') return true;
  return e.code === 'Slash' && e.shiftKey;
}

/** 自包含的快捷键弹窗宿主：监听全局 ? 与 gitatlas:open-shortcuts 事件。 */
export function ShortcutsHost() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target)) return;
      if (!isShortcutKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(true);
    };
    const onOpenShortcuts = () => setOpen(true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener(OPEN_SHORTCUTS_EVENT, onOpenShortcuts);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener(OPEN_SHORTCUTS_EVENT, onOpenShortcuts);
    };
  }, []);

  if (!open) return null;

  return (
    <Modal
      title='键盘快捷键'
      icon={<Keyboard size={16} aria-hidden='true' />}
      onClose={() => setOpen(false)}
    >
      <div className='shortcuts'>
        {SHORTCUT_GROUPS.map((group) => (
          <section key={group.title} className='shortcut-group' aria-label={group.title}>
            <h3 className='shortcut-group__title'>{group.title}</h3>
            <table className='shortcut-table'>
              <tbody>
                {group.items.map((item) => (
                  <tr key={item.label} className='shortcut-row'>
                    <td className='shortcut-keys'>
                      {item.keys.length > 0
                        ? item.keys.map((k) => <kbd key={k}>{k}</kbd>)
                        : <span className='shortcut-none'>—</span>}
                    </td>
                    <td className='shortcut-label'>{item.label}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </Modal>
  );
}

export default ShortcutsHost;
