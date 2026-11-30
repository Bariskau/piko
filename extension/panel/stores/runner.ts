import { reactive } from 'vue';

// Named busy tasks: a task already running under the same key is not started twice.
export function createRunner(feedback: { clearError(): void; showError(value: unknown): void }) {
  const busy = reactive(new Set<string>());
  let disposed = false;
  return {
    busy,
    isBusy: (key: string) => busy.has(key),
    async run<T>(key: string, task: () => T | Promise<T>) {
      if (disposed || busy.has(key)) return;
      busy.add(key);
      try {
        feedback.clearError();
        return await task();
      } catch (error) {
        feedback.showError(error);
      } finally {
        busy.delete(key);
      }
    },
    dispose() {
      disposed = true;
    },
  };
}
