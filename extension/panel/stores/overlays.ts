import type { createMenus } from './menus.ts';
import { nextTick, reactive } from 'vue';

// Conversations and settings sit above the terminal: it stays mounted and keeps its size.
// Closing returns focus to the shown terminal, else to whatever opened the overlay.
export function createOverlays({
  menus,
  doc = globalThis.document,
  restoreFocus = () => false,
}: {
  menus: ReturnType<typeof createMenus>;
  doc?: Document;
  restoreFocus?: () => boolean;
}) {
  const state = reactive<{ current: 'sessions' | 'settings' | null; settingsTab: string }>({
    current: null,
    settingsTab: 'projects',
  });
  let returnTo: Element | null = null,
    disposed = false;
  function open(name: 'sessions' | 'settings') {
    menus.close({ focus: false });
    if (state.current === name) return;
    if (!state.current) returnTo = doc?.activeElement ?? null;
    state.current = name;
  }
  function close() {
    if (!state.current) return;
    state.current = null;
    const target = returnTo;
    returnTo = null;
    // After the DOM update, once the inert layers are interactive again.
    return nextTick(() => {
      if (disposed || restoreFocus()) return;
      if (target instanceof HTMLElement && target.isConnected && !target.closest('[hidden]'))
        target.focus();
    });
  }
  return {
    state,
    open,
    close,
    openSettings(tab?: string) {
      if (tab) state.settingsTab = tab;
      open('settings');
    },
    toggleConversations: () => (state.current === 'sessions' ? close() : open('sessions')),
    // A top bar menu (e.g. New chat) opened from an overlay: the overlay closes first, so the
    // menu is never clipped under it or inside an inert layer.
    async openMenu(id: string) {
      await close();
      if (!disposed && menus.openId.value !== id) menus.toggle(id);
    },
    dispose() {
      disposed = true;
      returnTo = null;
    },
  };
}
