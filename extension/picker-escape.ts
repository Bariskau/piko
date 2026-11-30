// A cancelled picker can disappear before the keyboard sends repeats or keyup.
// Keep the rest of this Escape press out of the underlying page or terminal.
export function consumePickerEscape(event: KeyboardEvent, target: Window | Document) {
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.type === 'keyup') return;
  const release = (next: Event) => {
    if (!(next instanceof KeyboardEvent) || next.key !== 'Escape') return;
    if (next.type === 'keydown' && !next.repeat) {
      cleanup();
      return;
    }
    next.preventDefault();
    next.stopImmediatePropagation();
    if (next.type === 'keyup') cleanup();
  };
  const cleanup = () => {
    target.removeEventListener('keydown', release, true);
    target.removeEventListener('keyup', release, true);
    window.removeEventListener('blur', cleanup);
  };
  target.addEventListener('keydown', release, true);
  target.addEventListener('keyup', release, true);
  window.addEventListener('blur', cleanup);
}
