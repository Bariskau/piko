// Option/Alt shortcuts by physical key: ⌘H hides Chrome on macOS and ⌘N/⌘, belong to the
// browser, so the page never sees them reliably. Never used while the terminal has focus.
const IS_MAC = /Mac/i.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '');
const SHORTCUT_KEYS: Readonly<Partial<Record<string, 'conversations' | 'newChat' | 'settings'>>> = {
  KeyH: 'conversations',
  KeyN: 'newChat',
  Comma: 'settings',
};

export function shortcutAction(
  event: Pick<KeyboardEvent, 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'code'>,
) {
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  return SHORTCUT_KEYS[event.code] || null;
}

export const SHORTCUTS = Object.fromEntries(
  Object.entries({ conversations: 'H', newChat: 'N', settings: ',' }).map(([k, key]) => [
    k,
    (IS_MAC ? '⌥' : 'Alt+') + key,
  ]),
);
