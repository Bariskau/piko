// Test-only DOM: a happy-dom window whose globals Vue's runtime-dom uses. Import this before
// importing vue or any component (runtime-dom reads `document` once, at load time).
import { AssertionError } from 'node:assert';
import { Window } from 'happy-dom';

export const window = new Window({
  url: 'http://127.0.0.1:4310/?tabId=7',
  settings: { disableIframePageLoading: true, disableJavaScriptFileLoading: true },
});
// Node has its own Event classes; DOM nodes only accept the window's.
const replaced = new Set(['Event', 'CustomEvent']);
for (const name of [
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'HTMLDialogElement',
  'HTMLIFrameElement',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'CustomEvent',
  'DragEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'CSS',
]) {
  const value: unknown = Reflect.get(window, name);
  if (value !== undefined && (Reflect.get(globalThis, name) === undefined || replaced.has(name)))
    Object.defineProperty(globalThis, name, {
      value:
        typeof value === 'function' && name[0] === name[0].toLowerCase()
          ? value.bind(window)
          : value,
      configurable: true,
      writable: true,
    });
}

// Waits for Vue's scheduler and pending promise callbacks.
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Typed queries ──
// Tests read HTML-only members (click, focus, dataset, hidden…), so a query fails the test when
// nothing matches or the match is not an HTML element, instead of handing back `Element | null`.
function html(node: unknown, problem: string): HTMLElement {
  if (!(node instanceof HTMLElement)) throw new AssertionError({ message: problem });
  return node;
}

/** The first HTML element matching `selector` under `root`. */
export function element(root: ParentNode, selector: string): HTMLElement {
  return html(root.querySelector(selector), `no HTML element matches ${selector}`);
}

/** Every element matching `selector` under `root`, in document order. */
export function all(root: ParentNode, selector: string): HTMLElement[] {
  return [...root.querySelectorAll(selector)].map((node) =>
    html(node, `${selector} matched a non-HTML element`),
  );
}

/** The element that has focus. */
export function focused(): HTMLElement {
  return html(document.activeElement, 'no HTML element has focus');
}

// Members of specific controls, checked on the element itself (the DOM classes of the test
// window are not all published as globals).
type With<K extends string, V> = HTMLElement & Record<K, V>;
const hasDisabled = (node: HTMLElement): node is With<'disabled', boolean> =>
  'disabled' in node && typeof node.disabled === 'boolean';
const hasOpen = (node: HTMLElement): node is With<'open', boolean> =>
  'open' in node && typeof node.open === 'boolean';
const hasValue = (node: HTMLElement): node is With<'value', string> =>
  'value' in node && typeof node.value === 'string';

/** `node` as a control with a `disabled` state (a button). */
export function buttonOf(node: HTMLElement): With<'disabled', boolean> {
  if (!hasDisabled(node))
    throw new AssertionError({ message: `<${node.tagName}> has no disabled state` });
  return node;
}

/** `node` as a `<dialog>` with its `open` state. */
export function dialogOf(node: HTMLElement): With<'open', boolean> {
  if (!hasOpen(node)) throw new AssertionError({ message: `<${node.tagName}> is not a dialog` });
  return node;
}

/** `node` as a text field with its `value`. */
export function fieldOf(node: HTMLElement): With<'value', string> {
  if (!hasValue(node)) throw new AssertionError({ message: `<${node.tagName}> has no value` });
  return node;
}
