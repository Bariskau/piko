import { ref } from 'vue';

// The error bar and the transient notice. Errors stay until dismissed; notices close after 3s or
// on their ✕. A replaced notice's timer can never close its replacement.
type NoticeKind = { tone: 'info' | 'warn' | 'success'; icon: string | null };
type Timer = ReturnType<typeof setTimeout>;
export function createFeedback({
  duration = 3000,
  setTimer = (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimer = (timer: Timer) => clearTimeout(timer),
} = {}) {
  const error = ref<string | null>(null);
  const notice = ref('');
  // How the notice reads: 'info', 'success' or 'warn', plus an optional allowlisted icon name.
  const noticeKind = ref<NoticeKind>({ tone: 'info', icon: null });
  let timer: Timer | undefined,
    shown = 0,
    disposed = false;
  function stopTimer() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }
  return {
    error,
    notice,
    noticeKind,
    showError(value: unknown) {
      if (!disposed) error.value = value instanceof Error ? value.message : String(value);
    },
    clearError() {
      error.value = null;
    },
    flash(message: string, { tone = 'info', icon = null }: Partial<NoticeKind> = {}) {
      stopTimer();
      if (disposed) return;
      const current = ++shown;
      noticeKind.value = { tone, icon };
      notice.value = message || '';
      if (message)
        timer = setTimer(() => {
          if (current === shown) notice.value = '';
        }, duration);
    },
    dismissNotice() {
      stopTimer();
      shown++;
      notice.value = '';
    },
    dispose() {
      disposed = true;
      stopTimer();
    },
  };
}
