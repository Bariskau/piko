import { safeImage } from './format.js';

import type { Selection, SelectionLink } from '../types.ts';
interface Options {
  api: { selections(id: string): Promise<Selection[]> };
  currentSession(): string | null;
  isLive(): boolean;
  showError(error: unknown): void;
  show(selection: Selection): void;
  onChange?(): void;
}
const oldestFirst = (list: readonly Selection[]) =>
  [...list].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

// Captured selections of the shown terminal. Read-only bookkeeping for reference details and
// chips; insertion into the prompt happens elsewhere, once, from the capture call.
export function createSelections({
  api,
  currentSession,
  isLive,
  showError,
  show,
  onChange = () => {},
}: Options) {
  // `ready` once the shown session's list has loaded (or failed); until then an unknown short
  // reference may still be one of its selections.
  let list: Selection[] = [],
    ready = false;
  // A loaded list never drops a selection captured while it was in flight.
  function merge(loaded: Selection[]) {
    const ids = new Set(loaded.map((s) => s.id));
    list = oldestFirst([...loaded, ...list.filter((s) => !ids.has(s.id))]);
    onChange();
  }
  return {
    get list() {
      return list;
    },
    get ready() {
      return ready;
    },
    reset() {
      ready = false;
      if (!list.length) return;
      list = [];
      onChange();
    },
    remember(selection: Selection) {
      if (list.some((s) => s.id === selection.id)) return;
      list = [...list, selection];
      onChange();
    },
    // The selection id a terminal reference names, only if this session knows it.
    resolve(link: SelectionLink) {
      const found = link.reference
        ? list.find((s) => s.reference === link.reference)
        : list.find((s) => s.id === link.id);
      return found?.id || null;
    },
    async load(id: string) {
      try {
        const loaded = await api.selections(id);
        if (currentSession() !== id) return;
        ready = true;
        merge(loaded);
      } catch (error) {
        if (currentSession() !== id) return;
        ready = true;
        onChange();
        if (isLive()) showError(error);
      }
    },
    async openById(id: string) {
      const sessionId = currentSession();
      if (!sessionId) return;
      let selection = list.find((s) => s.id === id);
      if (!selection) {
        try {
          const loaded = await api.selections(sessionId);
          if (currentSession() !== sessionId) return;
          merge(loaded);
          selection = list.find((s) => s.id === id);
        } catch (error) {
          showError(error);
          return;
        }
      }
      if (selection) show(selection);
      else
        showError(
          new Error('That selection belongs to another terminal session or no longer exists.'),
        );
    },
  };
}

const KIND_LABELS = { pick: 'element', shot: 'screenshot', region: 'region', grid: 'page map', bug: 'bug capture' };

// What the details dialog shows for one selection: the captured details stay structured (never
// cut as text), and the image is used only as a data image URL.
export function selectionDetails(selection: Selection) {
  const created = new Date(selection.createdAt);
  return {
    title: selection.label,
    kind: KIND_LABELS[selection.kind] || String(selection.kind || 'capture'),
    reference: typeof selection.reference === 'string' ? selection.reference : '',
    time: Number.isNaN(created.getTime()) ? '' : created.toLocaleString(),
    image: safeImage(selection.image) ? selection.image : null,
    details: selection.details ?? {},
  };
}
