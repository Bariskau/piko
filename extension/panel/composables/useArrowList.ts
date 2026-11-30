import type { Ref } from 'vue';
import { useListener } from './useListener.js';

// Roving ↑/↓ focus for a vertical list of controls inside `container` (a template ref).
export function useArrowList(
  container: Ref<HTMLElement | null>,
  selector: string,
  { paused = () => false }: { paused?: () => boolean } = {},
) {
  useListener(container, 'keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || paused()) return;
    const items = [...(container.value?.querySelectorAll<HTMLElement>(selector) || [])].filter(
      (n) => !n.hasAttribute('disabled') && n.getClientRects().length,
    );
    const index = items.findIndex((item) => item === document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    items[
      event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1)
    ]?.focus();
  });
}
