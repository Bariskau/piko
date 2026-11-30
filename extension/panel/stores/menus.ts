import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import { usePiko } from './piko.ts';
interface Entry {
  button(): HTMLElement | null;
  menu(): HTMLElement | null;
}

// Menu and listbox popups; at most one is open. Keys are handled in the capture phase so arrows
// and Escape belong to the open menu, never to lists, overlays or the terminal behind it.
export function createMenus(doc = globalThis.document) {
  const registry = new Map<string, Entry>();
  const active = shallowRef<(Entry & { id: string }) | null>(null);
  const items = () => [
    ...(active.value?.menu()?.querySelectorAll<HTMLElement>('.menu-item') || []),
  ];

  function close({ focus = true } = {}) {
    const current = active.value;
    if (!current) return;
    active.value = null;
    const button = current.button();
    if (focus && button?.isConnected) button.focus();
  }
  function toggle(id: string) {
    if (active.value?.id === id) {
      close();
      return;
    }
    close({ focus: false });
    const entry = registry.get(id);
    if (entry) active.value = { id, ...entry };
  }
  function onKeydown(event: KeyboardEvent) {
    if (!active.value) return;
    const list = items(),
      index = list.findIndex((item) => item === doc.activeElement);
    const move = (to: number) => {
      event.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index < 0 ? list.length - 1 : index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(list.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') close({ focus: false });
  }
  function onPointerDown(event: PointerEvent) {
    const current = active.value;
    if (
      current &&
      event.target instanceof Node &&
      !current.menu()?.contains(event.target) &&
      !current.button()?.contains(event.target)
    )
      close({ focus: false });
  }
  doc?.addEventListener('keydown', onKeydown, true);
  doc?.addEventListener('pointerdown', onPointerDown);
  return {
    openId: computed(() => active.value?.id ?? null),
    isOpen: () => active.value !== null,
    register(id: string, entry: Entry) {
      registry.set(id, entry);
    },
    unregister(id: string) {
      if (active.value?.id === id) close({ focus: false });
      registry.delete(id);
    },
    toggle,
    close,
    dispose() {
      active.value = null;
      doc?.removeEventListener('keydown', onKeydown, true);
      doc?.removeEventListener('pointerdown', onPointerDown);
    },
  };
}

// One registered popup: template refs for its button and PopupMenu, plus open state.
export function useMenu(id: string) {
  const { menus } = usePiko();
  const button = ref<HTMLElement | null>(null),
    popup = ref<{ $el: HTMLElement } | null>(null);
  menus.register(id, { button: () => button.value, menu: () => popup.value?.$el ?? null });
  onBeforeUnmount(() => menus.unregister(id));
  return {
    button,
    popup,
    isOpen: computed(() => menus.openId.value === id),
    toggle: () => menus.toggle(id),
  };
}
