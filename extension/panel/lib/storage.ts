// Each Chrome tab has its own side panel; the active chat belongs to that tab only.
import type { PanelStorage } from '../types.ts';
export function storageScope(search: string) {
  const tabId = Number(new URLSearchParams(search || '').get('tabId'));
  return Number.isInteger(tabId) && tabId > 0 ? 'tab.' + tabId : 'standalone';
}

export function createScopedStorage(
  scope: string,
  backing: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): PanelStorage {
  const key = (name: string) => `piko-next.${scope}.${name}`;
  return {
    get: (name) => {
      try {
        return backing().getItem(key(name));
      } catch {
        return null;
      }
    },
    set: (name, value) => {
      try {
        if (value == null) backing().removeItem(key(name));
        else backing().setItem(key(name), value);
      } catch {
        // Storage unavailable: nothing is restored.
      }
    },
  };
}
