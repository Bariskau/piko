import { shallowRef } from 'vue';

interface ConfirmOptions {
  title: string;
  lines?: string[];
  confirmLabel?: string;
  danger?: boolean;
}
// In-panel confirmation keeps the question next to the requesting action.
// At most one question is open; a newer one answers the previous with false.
export function createConfirm() {
  const request = shallowRef<Required<ConfirmOptions> | null>(null);
  let resolve: ((answer: boolean) => void) | null = null,
    disposed = false;
  const store = {
    request,
    isOpen: () => request.value !== null,
    confirm({ title, lines = [], confirmLabel = 'confirm', danger = false }: ConfirmOptions) {
      if (disposed) return Promise.resolve(false);
      resolve?.(false);
      request.value = { title, lines, confirmLabel, danger };
      return new Promise<boolean>((done) => {
        resolve = done;
      });
    },
    settle(value: boolean) {
      const done = resolve;
      resolve = null;
      request.value = null;
      done?.(value);
    },
    // An unmounted panel answers every open or later question with false.
    dispose() {
      disposed = true;
      store.settle(false);
    },
  };
  return store;
}
