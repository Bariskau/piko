import { markRaw } from 'vue';
import { TerminalView, type ViewOptions } from '../terminal.js';

// The single xterm instance, kept outside Vue's reactivity. TerminalPane lends its host element;
// the view is created lazily the first time a terminal is shown (xterm must measure cells) and is
// reused for every session, status update and overlay. Only a real unmount disposes it.
export function createTerminalSlot({
  api,
  xterm,
  onStatus,
  onError,
  onSelectionLink,
  resolveReference,
  referencesReady,
  onChips,
  onScrollState,
  onScrollback,
}: Omit<ViewOptions, 'Terminal' | 'FitAddon'> & {
  xterm: Pick<ViewOptions, 'Terminal' | 'FitAddon'>;
}) {
  let host: HTMLElement | null = null,
    view: TerminalView | null = null;
  return markRaw({
    mount(element: HTMLElement) {
      host = element;
    },
    unmount() {
      view?.dispose();
      view = null;
      host = null;
    },
    ensure() {
      if (!view) {
        if (!host) throw new Error('Terminal is not mounted.');
        view = new TerminalView(host, {
          ...xterm,
          api,
          onStatus,
          onError,
          onSelectionLink,
          resolveReference,
          referencesReady,
          onChips,
          onScrollState,
          onScrollback,
        });
      }
      return view;
    },
    get view() {
      return view;
    },
    detach() {
      view?.detach();
    },
    refreshReferences() {
      view?.refreshReferences();
    },
    clearChips() {
      view?.clearChips();
    },
    scrollToBottom() {
      view?.scrollToBottom();
    },
    forgetScroll(sessionId: string) {
      view?.forgetScroll(sessionId);
    },
    focus() {
      view?.focus();
    },
    hasFocus: () => !!view?.hasFocus(),
  });
}
