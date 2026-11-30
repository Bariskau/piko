import { consumePickerEscape } from './picker-escape.ts';
type Region = { x: number; y: number; width: number; height: number };
type Interaction = {
  operation: string;
  elementRef: string;
  state?: string;
  value?: string;
  key?: string;
  text?: string;
  timeoutMs?: number;
};
declare global {
  var __piko: boolean | undefined;
}
export {};
(() => {
  if (globalThis.__piko) return;
  globalThis.__piko = true;
  const refs = new Map<string, Element>();
  const nodeIDs = new WeakMap<Element, string>();
  const labels = new Map<string, string>();
  let nextID = 0;
  let pickerToken: string | undefined;
  let stopPicker: (() => void) | null = null;
  const documentID = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0');
  let generation = 0;
  let sourceVersion = 0;
  let mutationVersion = 0;
  let lastSnapshot: {
    snapshot: string;
    viewport: { width: number; height: number; scrollX: number; scrollY: number };
    elements: ReturnType<typeof describe>[];
    truncated: boolean;
    region?: Region;
    mutationVersion?: number;
    coordinateSpace?: string;
    capturedAt?: string;
  } | null = null;
  const ignored = 'script,style,meta,link,head,noscript,template,[hidden],[aria-hidden="true"]';
  function labelText(el: Element) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = '',
      node;
    while ((node = walker.nextNode()) && text.length < 72) {
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest(`${ignored},input,textarea,select,[contenteditable]`) ||
        !visible(parent)
      )
        continue;
      text += ` ${node.textContent}`;
    }
    return text;
  }
  function visible(el: unknown) {
    if (!(el instanceof Element) || el.closest(ignored)) return false;
    const r = el.getBoundingClientRect(),
      s = getComputedStyle(el);
    if (
      r.width <= 0 ||
      r.height <= 0 ||
      r.bottom <= 0 ||
      r.right <= 0 ||
      r.top >= innerHeight ||
      r.left >= innerWidth
    )
      return false;
    for (let parent: Element | null = el; parent; parent = parent.parentElement) {
      const ps = getComputedStyle(parent);
      if (ps.display === 'none' || ps.visibility === 'hidden' || Number(ps.opacity) === 0)
        return false;
    }
    return s.visibility !== 'collapse';
  }
  function describe(el: Element, id: string) {
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const roles: Partial<Record<string, string>> = {
      a: 'link',
      img: 'image',
      input: 'input',
      textarea: 'input',
      select: 'select',
      p: 'text',
      svg: 'icon',
      h1: 'heading',
      h2: 'heading',
      h3: 'heading',
      h4: 'heading',
    };
    const kind = el.getAttribute('role') || roles[tag] || tag;
    // Never read form values, password contents, full HTML, or script data.
    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('alt') ||
      el.getAttribute('placeholder') ||
      (['input', 'textarea', 'select'].includes(tag) ? '' : labelText(el)) ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 72);
    return {
      id,
      kind,
      label,
      ...(() => {
        const marked = el.closest('[data-piko-source]');
        const value = marked?.getAttribute('data-piko-source');
        return value && value.length <= 4000
          ? { sourceMarker: value, sourceExact: marked === el }
          : {};
      })(),
      position: `${r.y < innerHeight / 3 ? 'top' : r.y > (innerHeight * 2) / 3 ? 'bottom' : 'middle'}-${r.x + r.width / 2 < innerWidth / 3 ? 'left' : r.x + r.width / 2 > (innerWidth * 2) / 3 ? 'right' : 'center'}`,
      bounds: {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
    };
  }
  function register(el: Element) {
    const previous = nodeIDs.get(el);
    if (previous && refs.has(previous)) return previous;
    const id = `${documentID}:` + ++nextID;
    refs.set(id, el);
    nodeIDs.set(el, id);
    labels.set(id, labelText(el));
    if (refs.size > 1000) {
      const oldest = refs.keys().next().value;
      if (oldest !== undefined) refs.delete(oldest);
      if (oldest !== undefined) labels.delete(oldest);
    }
    return id;
  }
  function inspect(id: string) {
    const el = refs.get(id);
    if (!el?.isConnected || !visible(el) || labels.get(id) !== labelText(el))
      throw new Error('Element reference expired. Refresh the page map.');
    const s = getComputedStyle(el);
    return {
      ...describe(el, id),
      styles: Object.fromEntries(
        [
          'display',
          'padding',
          'margin',
          'gap',
          'width',
          'height',
          'color',
          'background-color',
          'font-size',
          'font-weight',
          'border-radius',
          'align-items',
          'justify-content',
        ].map((key) => [key, s.getPropertyValue(key)]),
      ),
    };
  }
  function map(limit = 60, region: Region | null = null) {
    generation++;
    const nodes = document.querySelectorAll(
      'button,a[href],input,textarea,select,img,svg,h1,h2,h3,h4,p,header,nav,main,section,article,footer,[role="button"],[role="tab"],[role="dialog"]',
    );
    const meaningful =
      'button,a[href],input,textarea,select,img,h1,h2,h3,h4,p,[role="button"],[role="tab"],[role="checkbox"],[role="switch"]';
    const textLeaves = [...document.querySelectorAll('label,span,div')].filter(
      (el) =>
        [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) &&
        !el.parentElement?.closest(meaningful) &&
        !el.querySelector(meaningful) &&
        !el.querySelector('label,span,div'),
    );
    const candidates = [...new Set([...nodes, ...textLeaves])]
      .filter((el) => {
        if (!visible(el) || el.closest('[data-piko-overlay]')) return false;
        if (
          el.matches('header,nav,main,section,article,footer,[role="dialog"]') &&
          el.querySelector(meaningful)
        )
          return false;
        if (el.parentElement?.closest('button,a[href],[role="button"],[role="tab"]')) return false;
        if (!region) return true;
        const r = el.getBoundingClientRect();
        return (
          r.right > region.x &&
          r.left < region.x + region.width &&
          r.bottom > region.y &&
          r.top < region.y + region.height
        );
      })
      .sort((a, b) => {
        const priority = (el: Element) =>
          el.matches('button,a[href],input,textarea,select,[role="button"],[role="tab"]')
            ? 0
            : el.matches('h1,h2,h3,h4,img')
              ? 1
              : 2;
        return priority(a) - priority(b);
      });
    const elements = [];
    let truncated = false;
    for (const el of candidates) {
      if (!visible(el)) continue;
      if (el.matches('svg') && el.closest('button,a,[role="button"]')) continue;
      if (elements.length === Math.min(80, Math.max(1, limit))) {
        truncated = true;
        break;
      }
      elements.push(describe(el, register(el)));
    }
    lastSnapshot = {
      snapshot: `${documentID}.${generation}`,
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      elements,
      truncated,
      ...(region
        ? {
            region,
            mutationVersion,
            coordinateSpace: 'viewport CSS pixels',
            capturedAt: new Date().toISOString(),
          }
        : {}),
    };
    return lastSnapshot;
  }
  function validate(snapshot: string) {
    if (
      snapshot !== `${documentID}.${generation}` ||
      !lastSnapshot ||
      (lastSnapshot.region && lastSnapshot.mutationVersion !== mutationVersion) ||
      lastSnapshot.viewport.scrollX !== scrollX ||
      lastSnapshot.viewport.scrollY !== scrollY ||
      lastSnapshot.viewport.width !== innerWidth ||
      lastSnapshot.viewport.height !== innerHeight
    )
      throw new Error('Page changed during capture. Take a fresh screenshot.');
    for (const item of lastSnapshot.elements) {
      const current = inspect(item.id);
      if (JSON.stringify(current.bounds) !== JSON.stringify(item.bounds))
        throw new Error('Layout changed during capture. Retry.');
    }
    return { valid: true };
  }
  function locate(id: string) {
    inspect(id);
    const el = refs.get(id);
    if (!el) throw Error('Element expired.');
    el.setAttribute('data-piko-ref', id);
    return { id };
  }
  function pickRegion(token: string) {
    stopPicker?.();
    pickerToken = token;
    const overlay = document.createElement('div');
    overlay.dataset.pikoOverlay = 'true';
    overlay.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;border:0!important;padding:0!important;z-index:2147483647!important;pointer-events:auto!important;cursor:crosshair!important;background:transparent!important;';
    const shadow = overlay.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.style.cssText =
      'position:absolute;pointer-events:none;border:2px solid #47DFA5;box-shadow:0 0 0 1px #10291f66;box-sizing:border-box;background:#47DFA518;';
    const hint = document.createElement('div');
    hint.textContent = 'Drag to capture an area · Esc to cancel';
    hint.style.cssText =
      'position:absolute;top:16px;left:16px;background:#242424;color:#47DFA5;padding:10px 14px;border:1px solid #47DFA560;border-radius:12px;font:13px -apple-system,sans-serif;pointer-events:none;';
    shadow.append(box, hint);
    document.documentElement.append(overlay);
    if (overlay.showPopover) {
      overlay.setAttribute('popover', 'manual');
      overlay.showPopover();
    }
    let start: { x: number; y: number } | null = null;
    const point = (e: MouseEvent) => ({
      x: Math.max(0, Math.min(innerWidth, e.clientX)),
      y: Math.max(0, Math.min(innerHeight, e.clientY)),
    });
    const rect = (e: MouseEvent) => {
      if (!start) throw Error('A region must start before it is measured.');
      const p = point(e);
      return {
        x: Math.min(start.x, p.x),
        y: Math.min(start.y, p.y),
        width: Math.abs(start.x - p.x),
        height: Math.abs(start.y - p.y),
      };
    };
    const block = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    function down(e: PointerEvent) {
      block(e);
      if (e.button === 0) start = point(e);
    }
    function move(e: PointerEvent) {
      block(e);
      if (!start) return;
      const r = rect(e);
      Object.assign(box.style, {
        left: r.x + 'px',
        top: r.y + 'px',
        width: r.width + 'px',
        height: r.height + 'px',
      });
    }
    function stop() {
      overlay.remove();
      stopPicker = null;
      pickerToken = undefined;
      for (const remove of listeners) remove();
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('keyup', key, true);
      window.removeEventListener('resize', cancel);
    }
    function notify(payload: Record<string, unknown>) {
      chrome.runtime.sendMessage({ type: 'piko:region', token, ...payload }).catch(() => {});
    }
    function cancel() {
      stop();
      notify({ cancelled: true });
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        consumePickerEscape(e, window);
        cancel();
      } else if (e.type === 'keydown') block(e);
    }
    function up(e: PointerEvent) {
      block(e);
      if (!start) return;
      const region = rect(e);
      stop();
      document.addEventListener('click', block, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', block, true), 300);
      if (region.width < 8 || region.height < 8) {
        notify({ cancelled: true });
        return;
      }
      // Wait for the selection overlay to leave the compositor before capture.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        try { notify({ region, map: map(40, region) }); }
        catch { notify({ cancelled: true }); }
      }));
    }
    function listen<K extends keyof DocumentEventMap>(
      name: K,
      fn: (event: DocumentEventMap[K]) => void,
    ) {
      document.addEventListener(name, fn, { capture: true, passive: false });
      return () => document.removeEventListener(name, fn, true);
    }
    const listeners = [
      listen('pointerdown', down),
      listen('pointermove', move),
      listen('pointerup', up),
      listen('pointercancel', cancel),
      listen('wheel', block),
      listen('scroll', cancel),
    ];
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', key, true);
    window.addEventListener('resize', cancel);
    stopPicker = cancel;
    overlay.tabIndex = -1;
    window.focus();
    overlay.focus({ preventScroll: true });
    return { picking: true };
  }
  function matched(id: string) {
    inspect(id);
    const el = refs.get(id),
      rules: Array<{
        selector: string;
        css: string;
        stylesheet: string | null;
        inherited: boolean;
        conditions: string[];
      }> = [];
    if (!el) throw Error('Element expired.');
    let inaccessible = 0;
    function walk(
      list: CSSRuleList,
      href: string | null,
      target: Element,
      inherited: boolean,
      conditions: string[] = [],
    ) {
      for (const rule of list) {
        if (rules.length >= 60) return;
        if (rule instanceof CSSStyleRule) {
          try {
            if (target.matches(rule.selectorText))
              rules.push({
                selector: rule.selectorText,
                css: rule.style.cssText.slice(0, 2000),
                stylesheet: href,
                inherited,
                conditions,
              });
          } catch {}
        } else if (rule instanceof CSSGroupingRule) {
          if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
          walk(rule.cssRules, href, target, inherited, [
            ...conditions,
            (rule instanceof CSSConditionRule && rule.conditionText) || rule.cssText.split('{')[0],
          ]);
        }
      }
    }
    let target: Element | null = el;
    for (let depth = 0; target && depth < 3; target = target.parentElement, depth++)
      for (const sheet of document.styleSheets) {
        try {
          walk(sheet.cssRules, sheet.href, target, depth > 0);
        } catch {
          inaccessible++;
        }
      }
    return {
      inline: el.getAttribute('style') || '',
      rules,
      inaccessibleStylesheets: inaccessible,
      truncated: rules.length >= 60,
      limitations: [
        'Matching rules, not a full cascade winner calculation.',
        'Exact source lines and cross-origin styles may be unavailable.',
      ],
    };
  }
  function pick(token: string) {
    stopPicker?.();
    pickerToken = token;
    const overlay = document.createElement('div');
    overlay.dataset.pikoOverlay = 'true';
    overlay.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;pointer-events:none!important;z-index:2147483647!important;overflow:visible!important;';
    const shadow = overlay.attachShadow({ mode: 'open' });
    const outline = document.createElement('div');
    outline.style.cssText =
      'position:absolute;box-sizing:border-box;pointer-events:none;border:2px solid #47DFA5;box-shadow:0 0 0 1px #10291f66;background:#47DFA512;border-radius:5px;display:none;';
    const badge = document.createElement('div');
    badge.style.cssText =
      'position:absolute;pointer-events:none;display:none;font:11px/1.4 -apple-system,sans-serif;color:#47DFA5;background:#242424;border:1px solid #47DFA560;border-radius:6px;padding:4px 7px;white-space:nowrap;';
    shadow.append(outline, badge);
    document.documentElement.append(overlay);
    // A top-layer popover is not offset by a transformed page root.
    if (typeof overlay.showPopover === 'function') {
      overlay.setAttribute('popover', 'manual');
      overlay.showPopover();
    }
    let point: MouseEvent | null = null;
    function target(event: MouseEvent) {
      const hit =
        document.elementFromPoint?.(event.clientX, event.clientY) ||
        event.composedPath?.()[0] ||
        event.target;
      if (
        !(hit instanceof Element) ||
        hit === overlay ||
        hit.closest('[data-piko-overlay]') ||
        hit === document.body ||
        hit === document.documentElement ||
        !visible(hit)
      )
        return null;
      // Tiny SVG paths and nested spans should select their actual control.
      return (
        hit.closest('button,a[href],input,select,textarea,[role="button"],[role="tab"]') || hit
      );
    }
    let previousTarget: Element | null = null;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    function draw(el: Element | null, snap = false) {
      if (!el) {
        previousTarget = null;
        outline.style.display = badge.style.display = 'none';
        return;
      }
      const r = el.getBoundingClientRect();
      if (snap || !previousTarget || reducedMotion?.matches) {
        outline.style.transition = badge.style.transition = 'none';
      } else if (previousTarget !== el) {
        outline.style.transition =
          'left 140ms cubic-bezier(.2,.8,.2,1), top 140ms cubic-bezier(.2,.8,.2,1), width 140ms cubic-bezier(.2,.8,.2,1), height 140ms cubic-bezier(.2,.8,.2,1)';
        badge.style.transition = 'left 140ms ease-out, top 140ms ease-out';
      }
      previousTarget = el;
      const x = Math.max(0, r.left),
        y = Math.max(0, r.top);
      const width = Math.max(0, Math.min(innerWidth, r.right) - x);
      const height = Math.max(0, Math.min(innerHeight, r.bottom) - y);
      Object.assign(outline.style, {
        display: 'block',
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      badge.textContent = `${el.tagName.toLowerCase()} · ${Math.round(r.width)} × ${Math.round(r.height)} · Esc to cancel`;
      Object.assign(badge.style, {
        display: 'block',
        left: `${Math.min(x, Math.max(0, innerWidth - 240))}px`,
        top: `${y > 30 ? y - 28 : Math.min(innerHeight - 26, y + height + 4)}px`,
      });
    }
    function move(event: PointerEvent) {
      point = event;
      draw(target(event));
    }
    function reposition() {
      if (point) draw(target(point), true);
    }
    function leave() {
      point = null;
      draw(null);
    }
    function blockPointer(event: Event) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function stop() {
      overlay.remove();
      document.removeEventListener('pointermove', move, true);
      document.removeEventListener('click', click, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('keyup', key, true);
      document.removeEventListener('pointerdown', blockPointer, true);
      document.removeEventListener('pointerup', blockPointer, true);
      document.removeEventListener('scroll', reposition, true);
      document.removeEventListener('mouseleave', leave, true);
      window.removeEventListener('resize', reposition);
      stopPicker = null;
      pickerToken = undefined;
    }
    function click(event: MouseEvent) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const el = target(event);
      if (!(el instanceof Element && visible(el))) return cancel();
      let element: ReturnType<typeof inspect>;
      try { element = inspect(register(el)); } catch { return cancel(); }
      stop();
      chrome.runtime.sendMessage({ type: 'piko:selected', token, element }).catch(() => {});
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        consumePickerEscape(event, window);
        cancel();
      }
    }
    function cancel() {
      stop();
      chrome.runtime.sendMessage({ type: 'piko:pick-cancelled', token }).catch(() => {});
    }
    document.addEventListener('pointermove', move, true);
    document.addEventListener('click', click, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', key, true);
    document.addEventListener('pointerdown', blockPointer, true);
    document.addEventListener('pointerup', blockPointer, true);
    document.addEventListener('scroll', reposition, true);
    document.addEventListener('mouseleave', leave, true);
    window.addEventListener('resize', reposition);
    stopPicker = cancel;
    overlay.tabIndex = -1;
    window.focus();
    overlay.focus({ preventScroll: true });
    return { picking: true };
  }
  async function interaction(args: Interaction) {
    const { operation, elementRef, state, value, key, text } = args;
    const el = refs.get(elementRef);
    if (!el?.isConnected || labels.get(elementRef) !== labelText(el))
      throw new Error('Expired element reference. Get a fresh map.');
    const disabled = () =>
      el.matches(":disabled,[aria-disabled='true']") || !!el.closest('[inert]');
    if (['wait_for', 'assert_state'].includes(operation)) {
      const states = ['visible', 'hidden', 'enabled', 'disabled', 'expanded', 'collapsed', 'text'];
      if (
        !state ||
        !states.includes(state) ||
        (state === 'text' && (typeof text !== 'string' || !text.length || text.length > 500))
      )
        throw new Error('Invalid assertion condition.');
      const timeout = args.timeoutMs ?? 3000;
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > 5000)
        throw new Error('timeoutMs must be 0–5000.');
      const start = Date.now();
      let passed;
      do {
        // Keep the exact captured node during this bounded wait. Its own text
        // may change as the expected result; never resolve a replacement node.
        if (!el.isConnected)
          throw new Error('Reference expired during assertion. Reacquire; this is not a pass.');
        passed =
          state === 'visible'
            ? visible(el)
            : state === 'hidden'
              ? !visible(el)
              : state === 'enabled'
                ? !disabled()
                : state === 'disabled'
                  ? disabled()
                  : state === 'expanded'
                    ? el.getAttribute('aria-expanded') === 'true'
                    : state === 'collapsed'
                      ? el.getAttribute('aria-expanded') === 'false'
                      : typeof text === 'string' && labelText(el).includes(text);
        if (passed || operation === 'assert_state' || Date.now() - start >= timeout) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (true);
      return {
        passed,
        state,
        elementRef,
        elapsedMs: Date.now() - start,
        visible: visible(el),
        disabled: disabled(),
        expanded: el.getAttribute('aria-expanded'),
      };
    }
    if (stopPicker) throw new Error('Finish element picking before testing.');
    if (el.matches('input[type=password],input[type=file],input[type=hidden]'))
      throw new Error('Sensitive or unsupported input.');
    if (operation === 'scroll_to') {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      return { dispatched: true, operation, elementRef, verified: false };
    }
    if (!visible(el) || disabled())
      throw new Error('Target is hidden, outside viewport, or disabled.');
    const rect = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(hit === el || el.contains(hit)))
      throw new Error('Target is obscured. Inspect the page before retrying.');
    if (operation === 'click_element') {
      if (!(el instanceof HTMLElement))
        throw new Error('Select the containing interactive HTML element.');
      el.click();
    } else if (operation === 'fill_input' || operation === 'select_option') {
      if (typeof value !== 'string' || value.length > 2000)
        throw new Error('value must be a string under 2001 characters.');
      const proto =
        operation === 'select_option'
          ? HTMLSelectElement.prototype
          : el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
      if (
        operation === 'select_option'
          ? !(el instanceof HTMLSelectElement)
          : !(
              el instanceof HTMLTextAreaElement ||
              (el instanceof HTMLInputElement &&
                ['text', 'search', 'email', 'url', 'tel', 'number'].includes(el.type))
            )
      )
        throw new Error('Unsupported input. Use native text fields or select elements.');
      if ('readOnly' in el && el.readOnly) throw new Error('Input is read-only.');
      if (
        operation === 'select_option' &&
        el instanceof HTMLSelectElement &&
        !Array.from(el.options).some(
          (o) =>
            o.value === value &&
            !o.disabled &&
            !(o.parentElement instanceof HTMLOptGroupElement && o.parentElement.disabled),
        )
      )
        throw new Error('No enabled option with that value.');
      if (!(el instanceof HTMLElement)) throw Error('Target cannot receive focus.');
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (!setter) throw Error('No native setter for this control.');
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (operation === 'press_key') {
      if (
        ![
          'Enter',
          'Escape',
          'Tab',
          'ArrowDown',
          'ArrowUp',
          'ArrowLeft',
          'ArrowRight',
          ' ',
        ].includes(key ?? '')
      )
        throw new Error('Unsupported key.');
      if (!(el instanceof HTMLElement || el instanceof SVGElement))
        throw Error('Target cannot receive keyboard focus.');
      el.focus();
      if (document.activeElement !== el) throw new Error('Target cannot receive keyboard focus.');
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
    } else if (operation === 'hover_element') {
      for (const type of ['mouseover', 'mouseenter', 'mousemove'])
        el.dispatchEvent(
          new MouseEvent(type, { bubbles: type !== 'mouseenter', clientX: x, clientY: y }),
        );
    } else throw new Error('Unknown interaction.');
    return {
      dispatched: true,
      operation,
      elementRef,
      verified: false,
      inputMode: 'synthetic-dom',
      limitation:
        'Not trusted browser input. Verify the expected state separately; native key defaults and CSS hover are not emulated.',
    };
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'piko:interaction') {
      interaction(message).then(respond, (error) => respond({ error: error.message }));
      return true;
    }
    try {
      if (message.type === 'piko:source') {
        const nodes = document.querySelectorAll('[data-piko-source]');
        const markers = [];
        const unique = new Set();
        let visited = 0;
        for (const node of nodes) {
          if (++visited > 1000) break;
          const value = node.getAttribute('data-piko-source');
          if (!value || value.length > 4000 || unique.has(value)) continue;
          unique.add(value);
          if (markers.length >= 80) break;
          markers.push(value);
        }
        respond({
          markers,
          documentId: documentID,
          revision: sourceVersion,
          readyState: document.readyState,
          truncated: visited < nodes.length || markers.length >= 80,
        });
      } else if (message.type === 'piko:map') respond(map(message.limit));
      else if (message.type === 'piko:inspect') respond(inspect(message.id));
      else if (message.type === 'piko:pick') respond(pick(message.token));
      else if (message.type === 'piko:pick-region') respond(pickRegion(message.token));
      else if (message.type === 'piko:cancel-pick') {
        const removed = !!stopPicker && message.token === pickerToken;
        if (removed) stopPicker?.();
        respond({ cancelled: true, removed });
      } else if (message.type === 'piko:validate') respond(validate(message.snapshot));
      else if (message.type === 'piko:locate') respond(locate(message.id));
      else if (message.type === 'piko:styles') respond(matched(message.id));
    } catch (error) {
      respond({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // Keep stable node references across unrelated updates and map requests.
  // Removed/relabelled nodes expire; never guess a replacement by selector.
  let sourceTimer: ReturnType<typeof setTimeout> | undefined;
  new MutationObserver((records) => {
    const changed = records.some((record) => {
      if (record.target instanceof Element && record.target.closest('[data-piko-overlay]'))
        return false;
      if (record.type === 'attributes' && record.attributeName === 'data-piko-ref') return false;
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (
        record.type === 'childList' &&
        nodes.length &&
        nodes.every((node) => node instanceof Element && node.hasAttribute('data-piko-overlay'))
      )
        return false;
      return true;
    });
    if (changed) {
      mutationVersion++;
      if (
        records.some(
          (r) =>
            r.attributeName === 'data-piko-source' ||
            [...r.addedNodes, ...r.removedNodes].some(
              (n) =>
                n instanceof Element &&
                (n.hasAttribute('data-piko-source') || n.querySelector('[data-piko-source]')),
            ),
        )
      ) {
        sourceVersion++;
        clearTimeout(sourceTimer);
        sourceTimer = setTimeout(() => {
          try {
            chrome.runtime.sendMessage({ type: 'piko:source-changed' }).catch(() => {});
          } catch {
            /* Extension may have reloaded. */
          }
        }, 200);
      }
      for (const [id, el] of refs) {
        if (!el.isConnected || labels.get(id) !== labelText(el)) {
          refs.delete(id);
          labels.delete(id);
        }
      }
    }
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
})();
