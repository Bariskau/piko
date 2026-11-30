import { consumePickerEscape } from '../../picker-escape.ts';
import type { createPiko } from '../stores/piko.ts';
import { shortcutAction } from '../lib/shortcuts.js';
import { useListener } from './useListener.js';

// Escape closes an overlay; ⌥H conversations, ⌥N the New chat provider menu, ⌥, settings. Keys
// typed into the terminal or an open dialog are never taken. ⌥N never launches by itself.
export function useShortcuts(
  {
    overlays,
    session,
    confirm,
  }: Pick<ReturnType<typeof createPiko>, 'overlays' | 'session' | 'confirm'>,
  doc = document,
) {
  const cancelOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && session.cancelPicker()) consumePickerEscape(event, doc);
  };
  useListener(doc, 'keydown', cancelOnEscape, true);
  useListener(doc, 'keyup', cancelOnEscape, true);
  useListener(doc, 'keydown', (event) => {
    if (event.defaultPrevented || session.selection.value || confirm.isOpen()) return;
    if (session.terminal.hasFocus()) return;
    if (event.key === 'Escape' && overlays.state.current) {
      event.preventDefault();
      overlays.close();
      return;
    }
    const action = shortcutAction(event);
    if (!action) return;
    event.preventDefault();
    if (action === 'conversations') overlays.toggleConversations();
    else if (action === 'settings') overlays.open('settings');
    else overlays.openMenu('new-chat');
  });
}
