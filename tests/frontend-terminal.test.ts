import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sizeChanged,
  rafCoalescer,
  createReplayGuard,
  TerminalView,
  TERMINAL_OPTIONS,
  selectionLinkRanges,
  referenceEraseLength,
  logicalLine,
  selectionLinkProvider,
  fittingRows,
  fittingCols,
  visibleReferences,
  chipBoxes,
  scrollOffset,
  createScrollMemory,
  SCROLL_MEMORY,
  hasScrollback,
  coarseWheelButton,
  isWheelReport,
  WHEEL_REPORTS,
} from '../extension/panel/terminal.ts';
import { piko } from '../extension/panel/colors.ts';
import type { ViewOptions } from '../extension/panel/terminal.ts';
import type {
  Terminal,
  ITerminalOptions,
  ITerminalAddon,
  IDisposable,
  IBuffer,
  IBufferLine,
  IBufferCell,
  ILink,
  ILinkProvider,
} from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type {
  SelectionLink,
  TerminalConnectOptions,
  TerminalSize,
  TerminalStatusName,
} from '../extension/panel/types.ts';

// ── typed fakes ──
// Every fake below declares only members the real xterm or DOM type also has, with the real
// member types (or wider ones), so the real type is assignable to the fake's. Handing a fake to
// the panel is then one plain narrowing assertion at the boundary, never a forced conversion.
type FakeCell = Pick<IBufferCell, 'getChars' | 'getWidth'>;
interface FakeLine {
  isWrapped: IBufferLine['isWrapped'];
  length?: IBufferLine['length'];
  getCell?(x: number): FakeCell | undefined;
  translateToString(trimRight?: boolean): string;
}
interface FakeBuffer {
  type?: IBuffer['type'];
  baseY?: number;
  viewportY?: number;
  getLine(y: number): FakeLine | null | undefined;
}
type FakeEvent = (listener: () => void) => IDisposable;
interface FakeBuffers {
  active: FakeBuffer;
  onBufferChange?: FakeEvent;
}
type FakeModes = Pick<Terminal['modes'], 'mouseTrackingMode'>;
type MouseMode = FakeModes['mouseTrackingMode'];
type Box = Partial<Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>>;
interface FakeScreen {
  getBoundingClientRect(): Box;
  dispatchEvent?(event: Event): boolean;
}
interface FakeHost {
  clientWidth: number;
  clientHeight: number;
  contains(node: Node | null): boolean;
  querySelector?(selector: string): FakeScreen | null;
  parentElement?: { getBoundingClientRect(): Box } | null;
}
const asHost = (host: FakeHost) => host as HTMLElement;
const asBuffer = (buffer: FakeBuffer) => buffer as IBuffer;
const termOf = (buffer: FakeBuffer) => ({ buffer: { active: buffer } }) as Pick<Terminal, 'buffer'>;

type Server = Required<Pick<TerminalConnectOptions, 'onOutput' | 'onState' | 'onError'>>;
type Chips = Array<Partial<ReturnType<typeof chipBoxes>[number]>>;
type Anchor = NonNullable<Parameters<ReturnType<typeof createScrollMemory>['save']>[1]>;
type Reply<C> = { called: C; links?: ILink[] };
interface Known {
  id: string;
  reference: string;
}

// A value the test cannot go on without; a missing one fails the test with its name.
function need<T>(value: T | null | undefined, what = 'value'): T {
  assert.ok(value != null, `${what} is missing`);
  return value;
}
// Calls `fn` with arguments outside its signature, only to assert its runtime guard: xterm and
// the DOM hand these functions whatever they have, unchecked by Piko's types.
function callUnchecked<R>(fn: (...args: never[]) => R, ...args: unknown[]): R {
  const loose: { call(...args: unknown[]): R } = { call: fn };
  return loose.call(...args);
}
// The connection callbacks the view registered with api.connect.
function serverOf(callbacks: TerminalConnectOptions | undefined): Server {
  const { onOutput, onState, onError } = need(callbacks, 'the api.connect call');
  return {
    onOutput: need(onOutput, 'onOutput'),
    onState: need(onState, 'onState'),
    onError: need(onError, 'onError'),
  };
}
// What a link provider answers for buffer row y, when it answers at once.
function provided(provider: Pick<ILinkProvider, 'provideLinks'>, y: number) {
  const reply: { links?: ILink[] } = {};
  provider.provideLinks(y, (links) => {
    reply.links = links;
  });
  return reply.links;
}
// Activates a link as xterm does: the mouse event, then the link's own text.
const click = (
  link: ILink,
  event: Pick<MouseEvent, 'preventDefault'> = { preventDefault() {} },
) => link.activate(event as MouseEvent, link.text);
const immediateFrame: typeof requestAnimationFrame = (cb) => {
  cb(0);
  return 0;
};
class InertResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

test('Backspace erases only a known reference ending at the cursor, including soft wraps', async () => {
  const { default: headless } = await import('@xterm/headless');
  const term = new headless.Terminal({cols: 12, rows: 4, allowProposedApi: true});
  try {
    const length = async (text: string) => {
      term.reset();
      await new Promise<void>(done => term.write(text, done));
      return referenceEraseLength(term.buffer.active, ({reference}) => reference === '[Element:1]' ? 'id' : null);
    };
    assert.equal(await length('xx [Element:1] '), 12);
    assert.equal(await length('xx [Element:1] next\x1b[5D'), 11);
    for (const value of ['hello', '[Element:2]', '[Element:', '[Element:1] x', '[Ele\r\nment:1]']) {
      assert.equal(await length(value), 1);
    }
  } finally { term.dispose(); }
});

test('only integer size changes are reported', () => {
  assert.equal(sizeChanged(null, { cols: 80, rows: 24 }), true);
  assert.equal(sizeChanged({ cols: 80, rows: 24 }, { cols: 80, rows: 24 }), false);
  assert.equal(sizeChanged({ cols: 80, rows: 24 }, { cols: 81, rows: 24 }), true);
  assert.equal(sizeChanged({ cols: 80, rows: 24 }, { cols: 80.5, rows: 24 }), false);
  assert.equal(sizeChanged({ cols: 80, rows: 24 }, { cols: 0, rows: 24 }), false);
  assert.equal(callUnchecked(sizeChanged, { cols: 80, rows: 24 }, undefined), false);
});

test('fit requests coalesce into one call per frame', () => {
  const frames: FrameRequestCallback[] = [];
  let calls = 0;
  const schedule = rafCoalescer(
    () => calls++,
    (cb) => frames.push(cb),
  );
  schedule();
  schedule();
  schedule();
  assert.equal(frames.length, 1);
  need(frames.shift(), 'the queued frame')(0);
  assert.equal(calls, 1);
  schedule();
  assert.equal(frames.length, 1);
});

test('rows that would overflow the padded terminal are trimmed using rendered row height', () => {
  assert.equal(fittingRows(41, 738, 730), 40, '41×18px rows do not fit 730px');
  assert.equal(fittingRows(40, 720, 730), 40, 'already fitting stays');
  assert.equal(fittingRows(10, 180, 179.6), 10, 'sub-pixel rounding tolerated');
  assert.equal(fittingRows(5, 0, 100), 5, 'unmeasured screen leaves FitAddon result');
  assert.equal(fittingRows(3, 90, 10), 1, 'never below one row');
});

test('columns that would reach under the scrollbar are trimmed using rendered cell width', () => {
  assert.equal(fittingCols(42, 327.6, 318), 40, '42×7.8px cells do not fit 318px');
  assert.equal(fittingCols(40, 312, 312), 40, 'an exact fit stays');
  assert.equal(
    fittingCols(40, 312, 311.9),
    39,
    'no sub-pixel tolerance: the scrollbar starts there',
  );
  assert.equal(fittingCols(5, 0, 100), 5, 'unmeasured screen leaves FitAddon result');
  assert.equal(fittingCols(9, 72, 3), 2, 'never below FitAddon’s minimum');
});

// Real FitAddon arithmetic (proposeDimensions, FitAddon.ts): parent computed border-box width and
// height, minus the .xterm element's own padding (none) and the 5px scrollbar; the host's padding is
// ignored. The fake screen renders cols × 7.8px and rows × 16.25px, as xterm's DOM renderer does.
test('the fitted grid ends left of xterm’s scrollbar at every width, in every mode', () => {
  const CELL = 7.8,
    ROW = 16.25,
    PADDING = { paddingTop: '8px', paddingRight: '0px', paddingBottom: '8px', paddingLeft: '10px' };
  const resizes: Array<[number, number]> = [],
    sent: Array<[number, number]> = [];
  let term: Term | undefined;
  const live = () => need(term, 'the fake terminal');
  const screen: FakeScreen = {
    getBoundingClientRect: () => ({ width: live().cols * CELL, height: live().rows * ROW }),
  };
  const host: FakeHost = {
    clientWidth: 480,
    clientHeight: 400,
    contains: () => false,
    querySelector: (s) => (s === '.xterm-screen' ? screen : null),
  };
  class Term {
    options: ITerminalOptions;
    cols = 80;
    rows = 24;
    buffer: FakeBuffers = {
      active: { type: 'normal', baseY: 0, viewportY: 0, getLine: () => null },
    };
    modes: FakeModes = { mouseTrackingMode: 'none' };
    constructor(options: ITerminalOptions = {}) {
      term = this;
      this.options = options;
    }
    loadAddon(addon: ITerminalAddon) {}
    open(parent: HTMLElement) {}
    onData(listener: (data: string) => void) {
      return { dispose() {} };
    }
    registerLinkProvider(provider: ILinkProvider) {
      return { dispose() {} };
    }
    resize(cols: number, rows: number) {
      resizes.push([cols, rows]);
      Object.assign(this, { cols, rows });
    }
    write(data: string | Uint8Array, callback?: () => void) {
      callback?.();
    }
    reset() {}
    dispose() {}
  }
  class Fit {
    // The scrollbar width of the terminal this addon was loaded into (the only one in this test).
    proposeDimensions(): TerminalSize | undefined {
      const scrollbar = need(live().options.overviewRuler?.width, 'the scrollbar width');
      return {
        cols: Math.max(2, Math.floor((host.clientWidth - scrollbar) / CELL)),
        rows: Math.max(1, Math.floor(host.clientHeight / ROW)),
      };
    }
    fit() {
      throw new Error('fit() resizes to FitAddon’s overwide proposal first');
    }
  }
  const saved = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => PADDING as CSSStyleDeclaration;
  globalThis.ResizeObserver = InertResizeObserver;
  globalThis.requestAnimationFrame = immediateFrame;
  try {
    const view = new TerminalView(asHost(host), {
      Terminal: Term as typeof Terminal,
      FitAddon: Fit as typeof FitAddon,
      api: {
        connect: () => ({
          input() {},
          resize: (c: number, r: number) => {
            sent.push([c, r]);
          },
          dispose() {},
        }),
      },
    });
    view.attach('s1');
    view.state({ status: 'live' });
    const BAR_LEFT = () => host.clientWidth - TERMINAL_OPTIONS.overviewRuler.width;
    // The scrollbar is reserved in every buffer: no buffer, mouse mode or status change re-wraps
    // the CLI.
    const modes: Array<[IBuffer['type'], MouseMode, TerminalStatusName, number]> = [
      ['normal', 'none', 'live', 0],
      ['normal', 'none', 'live', 120],
      ['alternate', 'drag', 'live', 0],
      ['alternate', 'none', 'live', 0],
      ['alternate', 'any', 'disconnected', 0],
      ['normal', 'none', 'exited', 120],
    ];
    for (const width of [320, 360, 480, 600]) {
      host.clientWidth = width;
      resizes.length = 0;
      const { cols, rows } = view.fit();
      const right = 10 + cols * CELL;
      assert.ok(right <= BAR_LEFT(), `${width}: grid ends at ${right}, scrollbar at ${BAR_LEFT()}`);
      assert.ok(right + CELL > BAR_LEFT(), `${width}: no column is wasted`);
      assert.ok(8 + rows * ROW <= host.clientHeight - 8, `${width}: 8px bottom padding kept`);
      assert.ok(resizes.length <= 1, `${width}: one resize, straight to the final grid`);
      const fitted = view.size();
      for (const [type, mouse, status, baseY] of modes) {
        live().buffer.active = { type, baseY, viewportY: baseY, getLine: () => null };
        live().modes = { mouseTrackingMode: mouse };
        view.state({ status });
        assert.deepEqual(view.fit(), fitted, `${width}: ${type} ${mouse} ${status}`);
      }
      view.state({ status: 'live' });
      assert.equal(resizes.length, 1, `${width}: resized once, whatever the mode`);
    }
    // FitAddon alone would give 40, 45, 60 and 76 columns: the 10px left padding under the bar.
    assert.deepEqual(
      sent.map(([cols]) => cols),
      [39, 44, 59, 75],
      'the PTY hears each new width once',
    );
  } finally {
    globalThis.getComputedStyle = saved;
  }
});

test('replay guard ignores stale end tokens', () => {
  const guard = createReplayGuard();
  const first = guard.start();
  assert.equal(guard.active, true);
  const second = guard.start();
  guard.end(first);
  assert.equal(guard.active, true, 'an older replay must not release a newer one');
  guard.end(second);
  assert.equal(guard.active, false);
});

test('terminal keeps the demo rendering options', () => {
  for (const key of Object.keys(piko) as Array<keyof typeof piko>)
    assert.equal(TERMINAL_OPTIONS.theme[key], piko[key], 'palette ' + key);
  assert.equal(
    TERMINAL_OPTIONS.theme.overviewRulerBorder,
    piko.background,
    'ruler border blends into the terminal',
  );
  assert.equal(
    TERMINAL_OPTIONS.overviewRuler.width,
    5,
    'scrollbar is one third of xterm’s 14px default; FitAddon reserves the same',
  );
  assert.equal(TERMINAL_OPTIONS.fontSize, 13);
  assert.equal(TERMINAL_OPTIONS.lineHeight, 1.22);
  assert.equal(
    TERMINAL_OPTIONS.theme.scrollbarSliderBackground,
    '#4a4e58',
    'xterm’s slider matches Piko’s scrollbar thumbs',
  );
  assert.equal(TERMINAL_OPTIONS.theme.scrollbarSliderHoverBackground, '#6b707a');
  assert.equal(
    TERMINAL_OPTIONS.scrollSensitivity,
    2,
    'small wheel and trackpad deltas scroll twice xterm’s default',
  );
  assert.equal(
    'fastScrollSensitivity' in TERMINAL_OPTIONS,
    false,
    'modifier scrolling keeps xterm’s default',
  );
});

// Fakes for xterm's Terminal and FitAddon (injected, as the bundled app does) and ResizeObserver.
function harness({
  width = 400,
  height = 300,
  raf = immediateFrame,
}: { width?: number; height?: number; raf?: typeof requestAnimationFrame } = {}) {
  const writes: Array<string | Uint8Array> = [],
    resets: number[] = [],
    observers: Array<() => void> = [],
    providers: ILinkProvider[] = [],
    disposed: string[] = [];
  let dataHandler: ((data: string) => void) | undefined,
    wheelHandler: ((event: WheelEvent) => boolean) | undefined,
    term: FakeTerminal | undefined,
    fitSize: TerminalSize = { cols: 60, rows: 20 };
  const live = () => need(term, 'the fake terminal');
  class FakeTerminal {
    options: ITerminalOptions;
    cols = 80;
    rows = 24;
    modes: FakeModes = { mouseTrackingMode: 'none' };
    // Set only by the tests that give the terminal a screen or render events.
    buffer?: FakeBuffers;
    onRender?: FakeEvent;
    constructor(options: ITerminalOptions = {}) {
      term = this;
      this.options = options;
    }
    attachCustomWheelEventHandler(handler: (event: WheelEvent) => boolean) {
      wheelHandler = handler;
    }
    loadAddon(addon: ITerminalAddon) {}
    open(parent: HTMLElement) {}
    onData(handler: (data: string) => void): IDisposable {
      dataHandler = handler;
      return { dispose: () => disposed.push('data') };
    }
    registerLinkProvider(provider: ILinkProvider): IDisposable {
      providers.push(provider);
      return { dispose: () => disposed.push('links') };
    }
    write(data: string | Uint8Array, callback?: () => void) {
      writes.push(data);
      callback?.();
    }
    reset() {
      resets.push(writes.length);
    }
    focus() {}
    resize(cols: number, rows: number) {
      Object.assign(this, { cols, rows });
    }
    dispose() {
      disposed.push('term');
    }
  }
  class FakeFit {
    proposeDimensions(): TerminalSize | undefined {
      return fitSize;
    }
  }
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      observers.push(() => callback([], this));
    }
    observe() {}
    unobserve() {}
    disconnect() {
      disposed.push('observer');
    }
  };
  globalThis.requestAnimationFrame = raf;
  const host: FakeHost = { clientWidth: width, clientHeight: height, contains: () => false };
  const sent: {
    inputs: string[];
    resizes: Array<[number, number]>;
    connects: Array<{ id: string } & TerminalSize>;
    disposed: number;
  } = { inputs: [], resizes: [], connects: [], disposed: 0 };
  let callbacks: TerminalConnectOptions | undefined;
  const api: ViewOptions['api'] = {
    connect(id, options) {
      sent.connects.push({ id, cols: options.cols, rows: options.rows });
      callbacks = options;
      return {
        input: (d) => {
          sent.inputs.push(d);
        },
        resize: (c, r) => {
          sent.resizes.push([c, r]);
        },
        dispose: () => {
          sent.disposed++;
        },
      };
    },
  };
  const statuses: TerminalStatusName[] = [],
    links: string[] = [];
  const view = new TerminalView(asHost(host), {
    Terminal: FakeTerminal as typeof Terminal,
    FitAddon: FakeFit as typeof FitAddon,
    api,
    onStatus: (s) => statuses.push(s.status),
    onSelectionLink: (id) => links.push(id),
  });
  return {
    view,
    host,
    writes,
    resets,
    sent,
    statuses,
    observers,
    providers,
    links,
    disposed,
    // The fake class the view was built with, for tests that extend it.
    FakeTerminal,
    type: (data: string) => need(dataHandler, 'the onData handler')(data),
    // Like xterm: the custom handler first, then the event's own data, in the same call.
    wheel: (event: WheelEvent, data?: string) => {
      assert.equal(
        need(wheelHandler, 'the wheel handler')(event),
        true,
        'xterm keeps handling every wheel event',
      );
      if (data !== undefined) need(dataHandler, 'the onData handler')(data);
    },
    mouse: (mode: MouseMode) => {
      live().modes = { mouseTrackingMode: mode };
    },
    // Gives the latest fake terminal a screen.
    screen: (buffer: FakeBuffer) => {
      live().buffer = { active: buffer };
    },
    server: () => serverOf(callbacks),
    setFit: (size: TerminalSize) => {
      fitSize = size;
    },
  };
}

test('attach fits first and connects with the fitted size', () => {
  const t = harness();
  t.view.attach('s1');
  assert.deepEqual(t.sent.connects, [{ id: 's1', cols: 60, rows: 20 }]);
});

test('input is dropped until live and during snapshot replay', () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'connecting' });
  t.type('a');
  t.server().onState({ status: 'replaying' });
  const resetsBefore = t.resets.length;
  t.server().onOutput('\x1b[c');
  t.type('\x1b[?1;2c');
  assert.equal(
    t.sent.inputs.length,
    0,
    'replies produced by the replayed screen must not reach the CLI',
  );
  t.server().onState({ status: 'live' });
  t.type('b');
  assert.deepEqual(t.sent.inputs, ['b']);
  assert.equal(t.resets.length, resetsBefore, 'going live after replay must not reset again');
});

// Fake WheelEvents: only the fields xterm and Piko read. isTrusted mirrors a real device event.
type WheelFields = Pick<
  WheelEvent,
  | 'isTrusted'
  | 'deltaMode'
  | 'deltaX'
  | 'deltaY'
  | 'deltaZ'
  | 'shiftKey'
  | 'ctrlKey'
  | 'altKey'
  | 'metaKey'
>;
const wheelEvent = (deltaY: number, extra: Partial<WheelFields> = {}) => {
  const fields: WheelFields = {
    isTrusted: true,
    deltaMode: 0,
    deltaX: 0,
    deltaY,
    deltaZ: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...extra,
  };
  return fields as WheelEvent;
};
const DOWN = '\x1b[<65;12;7M',
  UP = '\x1b[<64;12;7M';

test('only coarse, trusted, vertical, unmodified wheel events count as mouse notches', () => {
  assert.equal(WHEEL_REPORTS, 2, 'a notch is sent twice in total, never more');
  assert.equal(coarseWheelButton(wheelEvent(80)), '65');
  assert.equal(coarseWheelButton(wheelEvent(120)), '65');
  assert.equal(coarseWheelButton(wheelEvent(-80)), '64');
  assert.equal(coarseWheelButton(wheelEvent(50)), '65', 'xterm’s own trackpad threshold');
  assert.equal(coarseWheelButton(wheelEvent(3, { deltaMode: 1 })), '65', 'line mode');
  assert.equal(coarseWheelButton(wheelEvent(-1, { deltaMode: 2 })), '64', 'page mode');
  const ignored: Array<[WheelEvent, string]> = [
    [wheelEvent(49), 'below 50px: trackpad by xterm’s heuristic'],
    [wheelEvent(-8), 'trackpad'],
    [wheelEvent(0), 'no vertical delta'],
    [wheelEvent(Number.NaN), 'not a number'],
    [wheelEvent(80, { isTrusted: false }), 'script-made event'],
    [wheelEvent(80, { deltaX: 4 }), 'mixed axis'],
    [wheelEvent(0, { deltaX: 100 }), 'horizontal'],
    [wheelEvent(80, { deltaZ: 1 }), 'depth axis'],
    [wheelEvent(80, { shiftKey: true }), 'shift'],
    [wheelEvent(80, { ctrlKey: true }), 'ctrl'],
    [wheelEvent(80, { altKey: true }), 'alt'],
    [wheelEvent(80, { metaKey: true }), 'meta'],
  ];
  for (const [event, why] of ignored) assert.equal(coarseWheelButton(event), null, why);
  assert.equal(callUnchecked(coarseWheelButton, null), null, 'no event');
});

test('only one exact native SGR wheel report matches its button', () => {
  assert.equal(isWheelReport(DOWN, '65'), true);
  assert.equal(isWheelReport(UP, '64'), true);
  assert.equal(isWheelReport('\x1b[<65;812;403M', '65'), true, 'SGR pixels: same structure');
  const others: Array<[string, string]> = [
    [UP, 'other direction'],
    [DOWN + DOWN, 'two reports'],
    ['\x1b[<65;12;7m', 'release form'],
    ['\x1b[<69;12;7M', 'shift-modified wheel'],
    ['\x1b[<73;12;7M', 'alt-modified wheel'],
    ['\x1b[<81;12;7M', 'ctrl-modified wheel'],
    ['\x1b[<0;12;7M', 'click'],
    ['\x1b[<32;12;7M', 'drag'],
    ['\x1b[<35;12;7M', 'move'],
    ["\x1b[Ma('", 'default X10 encoding'],
    ['\x1b[97;12;7M', 'URXVT encoding'],
    ['\x1b[B', 'arrow key'],
    ['\x1bOB', 'application arrow key'],
    ['\x1b[I', 'focus'],
    ['a' + DOWN, 'typed text before a report'],
    [DOWN + '\r', 'a report with typed text'],
  ];
  for (const [data, why] of others) assert.equal(isWheelReport(data, '65'), false, why);
  assert.equal(callUnchecked(isWheelReport, undefined, '65'), false, 'no data');
});

test('a coarse wheel notch in mouse-reporting mode sends xterm’s own report twice', () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  for (const mode of ['vt200', 'drag', 'any'] as const) {
    t.mouse(mode);
    t.sent.inputs.length = 0;
    t.wheel(wheelEvent(80), DOWN);
    t.wheel(wheelEvent(-120), UP);
    t.wheel(wheelEvent(3, { deltaMode: 1 }), DOWN);
    assert.deepEqual(t.sent.inputs, [DOWN + DOWN, UP + UP, DOWN + DOWN], mode);
  }
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(-8), UP);
  t.wheel(wheelEvent(40), DOWN);
  assert.deepEqual(t.sent.inputs, [UP, DOWN], 'trackpad deltas keep xterm’s single report');
  t.sent.inputs.length = 0;
  const passed: Array<Partial<WheelFields>> = [
    { shiftKey: true },
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { deltaX: 30 },
    { isTrusted: false },
  ];
  for (const extra of passed) t.wheel(wheelEvent(80, extra), DOWN);
  assert.deepEqual(t.sent.inputs, Array(6).fill(DOWN), 'anything else passes through unchanged');
  t.view.dispose();
});

test('the notch repeats only its own report, once, within its own event', async () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  t.mouse('drag');
  t.wheel(wheelEvent(80), UP);
  t.wheel(wheelEvent(80), '\x1b[M`,(');
  t.wheel(wheelEvent(80), '\x1b[<65;812;403M');
  assert.deepEqual(
    t.sent.inputs,
    [UP, '\x1b[M`,(', '\x1b[<65;812;403M\x1b[<65;812;403M'],
    'another direction or an unknown encoding is forwarded unchanged; SGR pixels repeat',
  );
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(80), DOWN);
  t.type(DOWN);
  t.type('q');
  assert.deepEqual(t.sent.inputs, [DOWN + DOWN, DOWN, 'q'], 'one-shot: later data is untouched');
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(80));
  await Promise.resolve();
  t.type(DOWN);
  assert.deepEqual(t.sent.inputs, [DOWN], 'an event without a report leaves nothing armed');
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(80));
  t.type('\x1b[200~x\x1b[201~');
  t.type(DOWN);
  assert.deepEqual(
    t.sent.inputs,
    ['\x1b[200~x\x1b[201~', DOWN],
    'other data consumes the notch without being repeated',
  );
  t.view.dispose();
});

test('the notch needs a live, shown session with wheel reporting', () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  for (const mode of ['none', 'x10'] as const) {
    t.mouse(mode);
    t.wheel(wheelEvent(80), '\x1b[B');
    t.wheel(wheelEvent(80), DOWN);
  }
  assert.deepEqual(
    t.sent.inputs,
    ['\x1b[B', DOWN, '\x1b[B', DOWN],
    'without wheel reporting (arrow fallback, scrollback, x10) nothing is repeated',
  );
  t.mouse('drag');
  t.sent.inputs.length = 0;
  t.server().onState({ status: 'replaying' });
  t.wheel(wheelEvent(80), DOWN);
  t.server().onState({ status: 'live' });
  t.type(DOWN);
  assert.deepEqual(
    t.sent.inputs,
    [DOWN],
    'nothing is sent during a replay, nothing kept for later',
  );
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(80), DOWN);
  assert.deepEqual(t.sent.inputs, [DOWN + DOWN], 'live again after the replay');
  t.sent.inputs.length = 0;
  t.wheel(wheelEvent(80));
  t.view.attach('s2');
  t.server().onState({ status: 'live' });
  t.type(DOWN);
  assert.deepEqual(t.sent.inputs, [DOWN], 'a notch never carries over to another session');
  t.sent.inputs.length = 0;
  t.host.clientWidth = 0;
  t.wheel(wheelEvent(80), DOWN);
  assert.deepEqual(t.sent.inputs, [DOWN], 'a hidden terminal repeats nothing');
  t.host.clientWidth = 400;
  t.server().onState({ status: 'exited', exitCode: 0 });
  t.wheel(wheelEvent(80), DOWN);
  assert.deepEqual(t.sent.inputs, [DOWN], 'an exited CLI receives nothing');
  t.view.dispose();
});

test('terminal resets on replaying, not on ordinary output or state changes', () => {
  const t = harness();
  t.view.attach('s1');
  const afterAttach = t.resets.length;
  t.server().onState({ status: 'replaying' });
  assert.equal(t.resets.length, afterAttach + 1);
  t.server().onOutput('hello');
  t.server().onState({ status: 'live' });
  t.server().onOutput('more');
  t.server().onState({ status: 'disconnected' });
  t.server().onState({ status: 'connecting' });
  assert.equal(t.resets.length, afterAttach + 1);
  t.server().onState({ status: 'replaying' });
  assert.equal(t.resets.length, afterAttach + 2, 'a reconnect snapshot resets once');
});

test('output passes through the colour stream into xterm', () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  t.server().onOutput('\x1b[38;2;255;0;0mred\x1b[0m');
  assert.ok(
    t.writes.some(
      (w) => typeof w === 'string' && w.includes('red') && !w.includes('38;2;255;0;0'),
    ),
    'truecolor is mapped to the Piko palette',
  );
});

test('resize is sent only on integer changes and never while hidden', () => {
  const t = harness();
  t.view.attach('s1');
  t.observers[0]();
  assert.deepEqual(t.sent.resizes, [], 'same size after attach');
  t.setFit({ cols: 70, rows: 20 });
  t.observers[0]();
  assert.deepEqual(t.sent.resizes, [[70, 20]]);
  t.observers[0]();
  assert.deepEqual(t.sent.resizes, [[70, 20]]);
  t.host.clientWidth = 0;
  t.setFit({ cols: 10, rows: 5 });
  t.observers[0]();
  assert.deepEqual(t.sent.resizes, [[70, 20]], 'a hidden host must not shrink the PTY');
});

test('switching sessions disposes the old connection and ignores its late output', () => {
  const t = harness();
  t.view.attach('s1');
  const old = t.server();
  t.view.attach('s2');
  assert.equal(t.sent.disposed, 1);
  const count = t.writes.length;
  old.onOutput('stale');
  assert.equal(t.writes.length, count);
  assert.equal(t.view.sessionId, 's2');
});

test('missing xterm classes are a visible error, not a silent blank', () => {
  assert.throws(
    () => new TerminalView({} as HTMLElement, { api: {} } as ViewOptions),
    /Terminal assets did not load/,
  );
  assert.throws(
    () => new TerminalView({} as HTMLElement, { api: {}, Terminal: class {} } as ViewOptions),
    /Terminal assets did not load/,
  );
});

test('dispose on a real unmount releases the socket and xterm without ending the PTY', () => {
  const t = harness();
  t.view.attach('s1');
  t.view.dispose();
  assert.equal(t.sent.disposed, 1, 'socket closed; the server keeps the PTY running');
  assert.deepEqual(t.disposed.sort(), ['data', 'links', 'observer', 'term']);
  assert.equal(t.view.connection, null);
});

test('a fit or replay callback queued before dispose does nothing afterwards', () => {
  const frames: FrameRequestCallback[] = [];
  {
    const t = harness({ raf: (cb) => frames.push(cb) });
    t.view.attach('s1');
    t.server().onState({ status: 'replaying' });
    t.setFit({ cols: 99, rows: 30 });
    t.observers[0]();
    assert.equal(frames.length, 1, 'a fit is queued for the next frame');
    const writes = t.writes.length;
    t.view.dispose();
    need(frames.shift(), 'the queued frame')(0);
    t.server().onState({ status: 'live' });
    t.server().onOutput('late');
    assert.deepEqual(t.sent.resizes, [], 'no resize after dispose');
    assert.equal(frames.length, 0, 'the replay end schedules no further fit');
    assert.equal(t.writes.length, writes, 'no late output written');
    t.view.attach('s2');
    t.view.detach();
    t.view.focus();
    assert.equal(t.sent.connects.length, 1, 'a disposed view never reconnects');
  }
});

// ── piko://selection links ──
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const REF = 'piko://selection/' + ID;
// rows: [{text, wrapped, wide:Set of cell indexes holding a 2-cell character}]
interface FakeRow {
  text: string;
  wrapped?: boolean;
  wide?: Set<number>;
}
function fakeBuffer(rows: FakeRow[], { viewportY = 0 } = {}): FakeBuffer {
  const lines = rows.map(({ text, wrapped = false, wide = new Set<number>() }): FakeLine => {
    const cells: FakeCell[] = [];
    [...text].forEach((ch, i) => {
      cells.push({ getChars: () => ch, getWidth: () => (wide.has(i) ? 2 : 1) });
      if (wide.has(i)) cells.push({ getChars: () => '', getWidth: () => 0 });
    });
    return {
      isWrapped: wrapped,
      length: cells.length,
      getCell: (x) => cells[x],
      translateToString: () => cells.map((c) => c.getChars()).join(''),
    };
  });
  return { viewportY, getLine: (y) => lines[y] };
}
const positions = (text: string) => [...text].map((_, i) => ({ x: i + 1, y: 1, width: 1 }));

test('only exact selection references are matched', () => {
  const claude = `❯ @piko_terminal:${REF} make it primary`;
  const [link] = selectionLinkRanges(claude, positions(claude));
  assert.equal(link.id, ID);
  assert.equal(link.start.x, claude.indexOf('piko://') + 1);
  assert.equal(link.end.x, claude.indexOf('piko://') + REF.length);
  const codex = `[Piko selection: ${REF}]`;
  assert.equal(selectionLinkRanges(codex, positions(codex)).length, 1);
  for (const text of [
    'https://example.com/a',
    `https://evil.example/${REF}`,
    `evil.${REF}`,
    `x${REF}`,
    `${REF}x`,
    `${REF}-1`,
    'piko://selection/not-a-uuid',
    `piko://other/${ID}`,
    `piko:/selection/${ID}`,
    `javascript:${REF}`.replace('javascript:', 'javascript:/'),
  ])
    assert.deepEqual(selectionLinkRanges(text, positions(text)), [], text);
});

test('wide characters before a reference keep cell columns aligned', () => {
  const buffer = fakeBuffer([{ text: '界 ' + REF, wide: new Set([0]) }]);
  const { text, positions: map } = logicalLine(asBuffer(buffer), 1);
  const [link] = selectionLinkRanges(text, map);
  assert.equal(link.start.x, 4, 'wide char occupies cells 1-2, space cell 3');
});

test('a reference soft-wrapped across rows is one link reachable from both rows', () => {
  const line = '→ ' + REF + ' done',
    split = 30;
  const buffer = fakeBuffer([
    { text: 'other row' },
    { text: line.slice(0, split) },
    { text: line.slice(split), wrapped: true },
  ]);
  const term = termOf(buffer);
  const opened: string[] = [];
  const provider = selectionLinkProvider(term, (id) => opened.push(id));
  for (const y of [2, 3]) {
    const result = need(provided(provider, y), 'the links of row ' + y);
    assert.equal(result.length, 1, 'row ' + y);
    assert.deepEqual(result[0].range.start, { x: 3, y: 2 });
    assert.deepEqual(result[0].range.end, { x: line.indexOf(' done') - split, y: 3 });
  }
  assert.equal(provided(provider, 1), undefined);
});

test('activating a link opens details and never types into the CLI', () => {
  const t = harness();
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  const buffer = fakeBuffer([{ text: 'ref ' + REF }]);
  t.screen(buffer);
  assert.equal(t.providers.length, 1, 'one provider registered for the terminal');
  const links = need(provided(t.providers[0], 1), 'the links of row 1');
  let prevented = false;
  click(links[0], {
    preventDefault() {
      prevented = true;
    },
  });
  assert.deepEqual(t.links, [ID]);
  assert.equal(prevented, true);
  assert.deepEqual(t.sent.inputs, []);
});

// ── short attachment references and their chips ──
const SHOT: Known = { id: '11111111-1111-4111-8111-111111111111', reference: '[SS:1]' };
const ELEMENT: Known = { id: '22222222-2222-4222-8222-222222222222', reference: '[Element:2]' };
const known: Known[] = [SHOT, ELEMENT, { id: ID, reference: '[Region:3]' }];
const resolve = (link: SelectionLink) =>
  (link.reference
    ? known.find((s) => s.reference === link.reference)
    : known.find((s) => s.id === link.id)
  )?.id || null;

test('short references are matched exactly; partial, empty and malformed tokens are not', () => {
  const text = 'a [SS:1] b [Element:2] c [Region:3] d [Map:4] e [Element:12]';
  assert.deepEqual(
    selectionLinkRanges(text, positions(text)).map((l) => l.reference),
    ['[SS:1]', '[Element:2]', '[Region:3]', '[Map:4]', '[Element:12]'],
  );
  for (const bad of [
    '[SS:]',
    '[SS:0]',
    '[SS:01]',
    '[SS:1',
    'SS:1]',
    '[Shot:1]',
    '[ss:1]',
    '[Element: 2]',
    '[Element:-2]',
    '[]',
  ])
    assert.deepEqual(selectionLinkRanges(bad, positions(bad)), [], bad);
});

test('only known short references are links; legacy UUID links stay clickable', () => {
  const line = `x [SS:1] [SS:9] piko://selection/${ID}`;
  const term = termOf(fakeBuffer([{ text: line }]));
  const opened: string[] = [];
  const links = need(
    provided(
      selectionLinkProvider(term, (id) => opened.push(id), resolve),
      1,
    ),
    'the links of row 1',
  );
  assert.deepEqual(
    links.map((l) => l.text),
    ['[SS:1]', 'piko://selection/' + ID],
    'the unknown [SS:9] is plain text',
  );
  click(links[0]);
  click(links[1]);
  assert.deepEqual(opened, [SHOT.id, ID]);
  const none = need(
    provided(
      selectionLinkProvider(term, () => {}),
      1,
    ),
    'the links of row 1 without a resolver',
  );
  assert.deepEqual(
    none.map((l) => l.text),
    ['piko://selection/' + ID],
    'with an empty list only the legacy reference is offered (looked up on click)',
  );
});

test('chips cover the exact cells of known references, after wide characters and across wraps', () => {
  const buffer = fakeBuffer([
    { text: '界 [SS:1] x [SS:7]', wide: new Set([0]) },
    { text: 'wrap [Elem' },
    { text: 'ent:2] tail', wrapped: true },
  ]);
  assert.deepEqual(visibleReferences(asBuffer(buffer), 3, resolve), [
    { id: SHOT.id, row: 0, col: 3, cells: 6 },
    { id: ELEMENT.id, row: 1, col: 5, cells: 5 },
    { id: ELEMENT.id, row: 2, col: 0, cells: 6 },
  ]);
});

test('chips follow scrolling: only references inside the viewport, at viewport rows', () => {
  const rows: FakeRow[] = Array.from({ length: 30 }, (_, i) => ({ text: `line ${i}` }));
  rows[12] = { text: 'ref [SS:1]' };
  rows[13] = { text: 'wrapped [Ele' };
  rows[14] = { text: 'ment:2]', wrapped: true };
  const at = (viewportY: number, height = 10) =>
    visibleReferences(asBuffer(fakeBuffer(rows, { viewportY })), height, resolve).map((c) => [
      c.id,
      c.row,
    ]);
  assert.deepEqual(at(10), [
    [SHOT.id, 2],
    [ELEMENT.id, 3],
    [ELEMENT.id, 4],
  ]);
  assert.deepEqual(
    at(14),
    [[ELEMENT.id, 0]],
    'a reference that starts above the viewport still marks its visible part',
  );
  assert.deepEqual(at(20), [], 'scrolled out of view');
});

test('the alternate buffer is scanned the same way, without viewport offset', () => {
  const buffer: FakeBuffer = {
    ...fakeBuffer([{ text: '  [Map:4] [Region:3]' }]),
    type: 'alternate',
  };
  delete buffer.viewportY;
  assert.deepEqual(
    visibleReferences(asBuffer(buffer), 1, resolve).map((c) => [c.id, c.col, c.cells]),
    [[ID, 10, 10]],
    'the unknown [Map:4] has no chip',
  );
});

test('chip boxes use measured screen cell geometry relative to the overlay origin', () => {
  const boxes = chipBoxes(
    [{ id: SHOT.id, row: 2, col: 4, cells: 6 }],
    { left: 20, top: 40, width: 640, height: 300 },
    { left: 10, top: 10 },
    { cols: 80, rows: 20 },
  );
  assert.deepEqual(boxes, [{ key: '2:4', id: SHOT.id, left: 42, top: 60, width: 48, height: 15 }]);
  assert.deepEqual(
    chipBoxes(
      [{ id: SHOT.id, row: 0, col: 0, cells: 1 }],
      { left: 0, top: 0, width: 0, height: 0 },
      { left: 0, top: 0 },
      { cols: 80, rows: 20 },
    ),
    [],
    'an unmeasured screen draws nothing',
  );
});

test('the view lays chips out once per frame from xterm render events and stops on dispose', () => {
  const frames: FrameRequestCallback[] = [];
  const t = harness({ raf: (cb) => frames.push(cb) });
  const renders = new Set<() => void>(),
    chips: Chips[] = [];
  const onRender: FakeEvent = (cb) => {
    renders.add(cb);
    return { dispose: () => renders.delete(cb) };
  };
  const screen: FakeScreen = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 240 }),
  };
  const host: FakeHost = {
    clientWidth: 800,
    clientHeight: 240,
    contains: () => false,
    querySelector: () => screen,
    parentElement: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  };
  const view = new TerminalView(asHost(host), {
    Terminal: class extends t.FakeTerminal {
      constructor(options: ITerminalOptions) {
        super(options);
        this.onRender = onRender;
        this.buffer = { active: fakeBuffer([{ text: 'go [SS:1] now' }]) };
      }
    } as typeof Terminal,
    FitAddon: class {
      fit() {}
    } as typeof FitAddon,
    api: t.view.api,
    resolveReference: resolve,
    onChips: (boxes) => chips.push(boxes),
  });
  frames.length = 0;
  for (const cb of renders) cb();
  for (const cb of renders) cb();
  assert.equal(frames.length, 1, 'renders coalesce into one layout per frame');
  need(frames.shift(), 'the queued frame')(0);
  assert.deepEqual(chips.at(-1), [
    { key: '0:3', id: SHOT.id, left: 30, top: 0, width: 60, height: 10 },
  ]);
  const emitted = chips.length;
  for (const cb of renders) cb();
  need(frames.shift(), 'the queued frame')(0);
  assert.equal(chips.length, emitted, 'an unchanged layout is not re-emitted');
  view.dispose();
  assert.equal(renders.size, 0, 'render subscription disposed');
  assert.deepEqual(chips.at(-1), [], 'overlay cleared on unmount');
  view.refreshReferences();
  assert.equal(frames.length, 0, 'nothing scheduled after dispose');
});

test('serials are positive safe integers: a long known serial matches, an unsafe one never does', () => {
  const longest = '[SS:9007199254740991]';
  const text = `${longest} [SS:9007199254740992] [Map:12345678901234567] [SS:1234567890123]`;
  assert.deepEqual(
    selectionLinkRanges(text, positions(text)).map((l) => l.reference),
    [longest, '[SS:1234567890123]'],
  );
  const term = termOf(fakeBuffer([{ text }]));
  const links = need(
    provided(
      selectionLinkProvider(
        term,
        () => {},
        (link) => (link.reference === longest ? SHOT.id : null),
      ),
      1,
    ),
    'the links of row 1',
  );
  assert.deepEqual(
    links.map((l) => l.text),
    [longest],
  );
});

// xterm's Linkifier caches a row's reply while the pointer stays on it, so a row whose short
// reference is unknown only because the list is still loading must be answered after the load.
function deferredProvider(line: string) {
  const state: {
    ready: boolean;
    known: Known[];
    pending: (() => void) | null;
    opened: string[];
  } = { ready: false, known: [], pending: null, opened: [] };
  const term = termOf(fakeBuffer([{ text: line }]));
  const provider = selectionLinkProvider(
    term,
    (id) => state.opened.push(id),
    (link) =>
      (link.reference
        ? state.known.find((s) => s.reference === link.reference)
        : state.known.find((s) => s.id === link.id)
      )?.id || null,
    {
      ready: () => state.ready,
      defer: (answer) => {
        state.pending = answer;
      },
    },
  );
  const ask = () => {
    const reply: Reply<boolean> = { called: false, links: undefined };
    provider.provideLinks(1, (links) => Object.assign(reply, { called: true, links }));
    return reply;
  };
  // Answers the waiting row, as the view does when the list arrives.
  const answer = () => need(state.pending, 'the deferred reply')();
  return { state, ask, answer };
}

test('before the selection list loads, a row with an unknown short reference waits for its reply', () => {
  const { state, ask, answer } = deferredProvider('restored [SS:1] here');
  const reply = ask();
  assert.equal(reply.called, false, 'no cached "no link" while the list is loading');
  state.known.push(SHOT);
  state.ready = true;
  answer();
  assert.equal(reply.called, true);
  const links = need(reply.links, 'the deferred links');
  assert.deepEqual(
    links.map((l) => l.text),
    ['[SS:1]'],
  );
  click(links[0]);
  assert.deepEqual(state.opened, [SHOT.id]);
});

test('after the load, unknown short references stay unlinked; plain rows never wait', () => {
  const { state, ask, answer } = deferredProvider('fake [SS:42]');
  const waiting = ask();
  state.ready = true;
  answer();
  assert.deepEqual(waiting, { called: true, links: undefined }, 'answered, with no link');
  state.pending = null;
  assert.deepEqual(ask(), { called: true, links: undefined }, 'answered at once once loaded');
  assert.equal(state.pending, null);
  const plain = deferredProvider(`text and piko://selection/${ID}`);
  const legacy = plain.ask();
  assert.equal(legacy.called, true, 'legacy-only rows are answered immediately');
  assert.equal(need(legacy.links, 'the legacy links').length, 1);
});

test('a waiting row is answered when the list arrives, superseded by a newer row, cancelled on detach', () => {
  const frames: FrameRequestCallback[] = [];
  const t = harness({ raf: (cb) => frames.push(cb) });
  const chips: Chips[] = [];
  let ready = false;
  const known: Known[] = [];
  // The resolver sees only what this session knows so far.
  const view = new TerminalView(asHost(t.host), {
    Terminal: class extends t.FakeTerminal {
      constructor(options: ITerminalOptions) {
        super(options);
        this.buffer = {
          active: fakeBuffer([{ text: 'a [SS:1]' }, { text: 'b [Element:2]' }, { text: 'c' }]),
        };
      }
    } as typeof Terminal,
    FitAddon: class {
      fit() {}
    } as typeof FitAddon,
    api: t.view.api,
    resolveReference: (link) =>
      known.find((s) => (link.reference ? s.reference === link.reference : s.id === link.id))?.id ||
      null,
    referencesReady: () => ready,
    onChips: (boxes) => chips.push(boxes),
  });
  const provider = need(t.providers.at(-1), 'the view’s link provider');
  const ask = (y: number) => {
    const reply: Reply<boolean> = { called: false };
    provider.provideLinks(y, (links) => Object.assign(reply, { called: true, links }));
    return reply;
  };
  const first = ask(1);
  const second = ask(2);
  assert.equal(first.called || second.called, false);
  view.refreshReferences();
  assert.equal(second.called, false, 'still loading: nothing answered');
  known.push(SHOT, ELEMENT);
  ready = true;
  view.refreshReferences();
  assert.equal(first.called, false, 'the superseded row is not answered into the newer row');
  assert.deepEqual(
    need(second.links, 'the newer row’s links').map((l) => l.text),
    ['[Element:2]'],
  );

  ready = false;
  known.length = 0;
  const third = ask(1);
  chips.push([{ key: 'old' }]);
  view.chipKey = JSON.stringify([{ key: 'old' }]);
  view.attach('s1');
  view.detach();
  assert.deepEqual(chips.at(-1), [], 'detach clears chips at once, before any frame');
  known.push(SHOT);
  ready = true;
  view.refreshReferences();
  assert.equal(third.called, false, 'detach cancels the old session’s waiting row');
  ready = false;
  known.length = 0;
  const fourth = ask(1);
  view.dispose();
  ready = true;
  view.refreshReferences();
  assert.equal(fourth.called, false, 'nothing answered after dispose');
});

test('a newer plain query supersedes a waiting row: the old row never answers after hydration', () => {
  let ready = false;
  const waiting: { answer: (() => void) | null } = { answer: null };
  const term = termOf(fakeBuffer([{ text: 'restored [SS:1]' }, { text: 'plain text' }]));
  const provider = selectionLinkProvider(
    term,
    () => {},
    (link) => (link.reference === '[SS:1]' && ready ? SHOT.id : null),
    {
      ready: () => ready,
      defer: (answer) => {
        waiting.answer = answer;
      },
    },
  );
  const replies: Array<[string, ILink[] | undefined]> = [];
  provider.provideLinks(1, (links) => replies.push(['row1', links]));
  assert.equal(replies.length, 0, 'row 1 waits for the list');
  provider.provideLinks(2, (links) => replies.push(['row2', links]));
  assert.deepEqual(replies, [['row2', undefined]], 'the plain row is answered at once');
  ready = true;
  need(waiting.answer, 'the deferred reply')();
  assert.deepEqual(replies, [['row2', undefined]], 'the stale row 1 reply never reaches xterm');
});

// Hover while the list loads, then a same-session reconnect replays the screen: the hovered row
// is answered only from the parsed snapshot once references are ready, so the click works there.
function replayHarness() {
  const t = harness({ raf: () => 0 });
  const s: {
    ready: boolean;
    known: Known[];
    chips: Chips[];
    parsed: Array<() => void>;
    opened: string[];
  } = { ready: false, known: [], chips: [], parsed: [], opened: [] };
  const screen: FakeRow[] = [{ text: 'Mock CLI' }, { text: '❯ see [SS:1] now' }];
  const view = new TerminalView(asHost(t.host), {
    Terminal: class extends t.FakeTerminal {
      constructor(options: ITerminalOptions) {
        super(options);
        this.buffer = { active: fakeBuffer(screen) };
      }
      reset() {
        need(this.buffer, 'the fake screen').active = fakeBuffer([]);
      }
      // The snapshot is "parsed" only when the test says so.
      write(data: string | Uint8Array, callback?: () => void) {
        if (data) need(this.buffer, 'the fake screen').active = fakeBuffer(screen);
        if (callback) s.parsed.push(callback);
      }
    } as typeof Terminal,
    FitAddon: class {
      fit() {}
    } as typeof FitAddon,
    api: t.view.api,
    resolveReference: (link) => s.known.find((x) => x.reference === link.reference)?.id || null,
    referencesReady: () => s.ready,
    onChips: (boxes) => s.chips.push(boxes),
    onSelectionLink: (id) => s.opened.push(id),
  });
  const provider = need(t.providers.at(-1), 'the view’s link provider');
  const ask = (y: number) => {
    const reply: Reply<number> = { called: 0, links: undefined };
    provider.provideLinks(y, (links) => Object.assign(reply, { called: reply.called + 1, links }));
    return reply;
  };
  view.attach('s1');
  t.server().onState({ status: 'live' });
  const hydrate = () => {
    s.known.push(SHOT);
    s.ready = true;
    view.refreshReferences();
  };
  // Always the current connection, so a replay after attach('s2') belongs to s2.
  const replay = () => {
    const server = t.server();
    server.onState({ status: 'replaying' });
    server.onOutput('Mock CLI\r\n❯ see [SS:1] now');
    server.onState({ status: 'live' });
  };
  const parse = () => s.parsed.splice(0).forEach((cb) => cb());
  // The first connect: its snapshot is parsed, the selection list is still loading.
  replay();
  parse();
  return { t, s, view, ask, hydrate, replay, parse };
}

for (const order of ['hydrate-then-parse', 'parse-then-hydrate'])
  test(`hover while loading → same-session replay → ${order}: the same row answers with its link`, () => {
    const { t, s, view, ask, hydrate, replay, parse } = replayHarness();
    const hovered = ask(2);
    assert.equal(hovered.called, 0, 'waits for the list');
    view.chipKey = JSON.stringify([{ key: 'old' }]);
    s.chips.length = 0;
    replay();
    assert.deepEqual(s.chips, [[]], 'chips clear synchronously on the replay reset');
    assert.equal(hovered.called, 0, 'never answered from the empty reset buffer');
    if (order === 'hydrate-then-parse') {
      hydrate();
      assert.equal(hovered.called, 0, 'references ready, but the snapshot is still parsing');
      parse();
    } else {
      parse();
      assert.equal(hovered.called, 0, 'snapshot parsed, but the list is still loading');
      hydrate();
    }
    assert.equal(hovered.called, 1, 'answered exactly once');
    const links = need(hovered.links, 'the hovered row’s links');
    assert.deepEqual(
      links.map((l) => l.text),
      ['[SS:1]'],
    );
    click(links[0]);
    assert.deepEqual(s.opened, [SHOT.id], 'the click on the same row opens the details');
    assert.deepEqual(t.sent.inputs, [], 'nothing typed into the CLI');
    view.dispose();
  });

test('a fresh query during a replay supersedes the waiting one; detach and dispose cancel', () => {
  {
    const { view, ask, hydrate, replay, parse } = replayHarness();
    const old = ask(2);
    replay();
    const fresh = ask(1);
    assert.equal(fresh.called, 0, 'every row waits while the snapshot parses');
    hydrate();
    parse();
    assert.equal(old.called, 0, 'the superseded row never answers');
    assert.deepEqual(fresh, { called: 1, links: undefined });
    view.dispose();
  }
  {
    const { s, view, ask, hydrate, replay, parse } = replayHarness();
    const old = ask(2);
    replay();
    view.attach('s2');
    hydrate();
    parse();
    assert.equal(old.called, 0, 'a session change cancels the waiting row');
    s.ready = false;
    s.known.length = 0;
    replay();
    const late = ask(2);
    view.dispose();
    hydrate();
    parse();
    assert.equal(late.called, 0, 'nothing answered after dispose');
  }
});

// ── reading position ──
// A public-API-shaped normal buffer built from logical lines: rows soft-wrap at the terminal
// width, the top is trimmed beyond scrollback + rows and a scrolled-up viewport stays on its
// content, as in xterm. Snapshot flushes (write callbacks) wait until run; scroll calls are recorded.
interface ScrollRow {
  text: string;
  wrapped: boolean;
}
interface ScrollBuffer extends FakeBuffer {
  type: IBuffer['type'];
  baseY: number;
  viewportY: number;
  rows: ScrollRow[];
  readonly length: number;
}
function scrollHarness({ scrollback = 1000, cols = 20, rows = 4 } = {}) {
  const flushes: Array<() => void> = [],
    calls: { toLine: number[]; bottom: number } = { toLine: [], bottom: 0 },
    states: boolean[] = [];
  let callbacks: TerminalConnectOptions | undefined, term: Term | undefined;
  const live = () => need(term, 'the fake terminal');
  const buffer: ScrollBuffer = {
    type: 'normal',
    baseY: 0,
    viewportY: 0,
    rows: [],
    get length() {
      return this.rows.length;
    },
    getLine(y) {
      const row = this.rows[y];
      return (
        row && {
          isWrapped: row.wrapped,
          translateToString: (trim) =>
            trim ? row.text.trimEnd() : row.text.padEnd(live().cols),
        }
      );
    },
  };
  const wrap = (line: string) => {
    const parts: ScrollRow[] = [];
    for (let i = 0; i === 0 || i < line.length; i += live().cols)
      parts.push({ text: line.slice(i, i + live().cols), wrapped: i > 0 });
    return parts;
  };
  const write = (lines: string[]) => {
    const following = buffer.viewportY === buffer.baseY;
    buffer.rows.push(...lines.flatMap(wrap));
    const trim = Math.max(0, buffer.rows.length - scrollback - live().rows);
    buffer.rows.splice(0, trim);
    buffer.baseY = Math.max(0, buffer.rows.length - live().rows);
    buffer.viewportY = following ? buffer.baseY : Math.max(0, buffer.viewportY - trim);
  };
  class Term {
    cols: number;
    rows: number;
    options: ITerminalOptions;
    buffer: FakeBuffers;
    constructor() {
      term = this;
      this.cols = cols;
      this.rows = rows;
      this.options = { scrollback };
      this.buffer = { active: buffer };
    }
    loadAddon(addon: ITerminalAddon) {}
    open(parent: HTMLElement) {}
    onData(listener: (data: string) => void) {
      return { dispose() {} };
    }
    registerLinkProvider(provider: ILinkProvider) {
      return { dispose() {} };
    }
    write(data: string | Uint8Array, callback?: () => void) {
      if (callback) flushes.push(callback);
    }
    reset() {
      Object.assign(buffer, { type: 'normal', baseY: 0, viewportY: 0, rows: [] });
    }
    scrollToLine(line: number) {
      calls.toLine.push(line);
      buffer.viewportY = line;
    }
    scrollToBottom() {
      calls.bottom++;
      buffer.viewportY = buffer.baseY;
    }
    focus() {}
    dispose() {}
  }
  globalThis.ResizeObserver = InertResizeObserver;
  globalThis.requestAnimationFrame = immediateFrame;
  const view = new TerminalView(
    asHost({ clientWidth: 400, clientHeight: 300, contains: () => false }),
    {
      Terminal: Term as typeof Terminal,
      FitAddon: class {
        fit() {}
      } as typeof FitAddon,
      api: {
        connect(id, options) {
          callbacks = options;
          return { input() {}, resize() {}, dispose() {} };
        },
      },
      onScrollState: ({ behind }) => states.push(behind),
    },
  );
  const server = () => serverOf(callbacks);
  // The server replays a snapshot of `lines`, drawn at `width` columns; returns its pending flush.
  const replay = (lines: string[], width = live().cols) => {
    server().onState({ status: 'replaying' });
    live().cols = width;
    write(lines);
    server().onState({ status: 'live' });
    return need(flushes.pop(), 'the snapshot flush');
  };
  // The reader scrolls the line `text` to the top of the viewport.
  const scrollTo = (text: string) => {
    buffer.viewportY = buffer.rows.findIndex((row) => !row.wrapped && row.text === text);
    assert.ok(buffer.viewportY >= 0 && buffer.viewportY < buffer.baseY, `${text} is scrollback`);
  };
  const top = () => buffer.rows[buffer.viewportY].text.trimEnd();
  return { view, buffer, calls, states, replay, write, scrollTo, top, server };
}
const lines = (from: number, to: number, name = 'line') =>
  Array.from({ length: to - from + 1 }, (_, i) => `${name} ${from + i}`);

test('the reading position is read from the normal buffer only; the alternate screen has none', () => {
  assert.equal(scrollOffset({ type: 'normal', baseY: 120, viewportY: 80 }), 40);
  assert.equal(scrollOffset({ type: 'normal', baseY: 120, viewportY: 120 }), 0);
  assert.equal(scrollOffset({ type: 'alternate', baseY: 0, viewportY: 0 }), 0);
  assert.equal(scrollOffset({ type: 'alternate', baseY: 9, viewportY: 2 }), 0, 'never invented');
  assert.equal(scrollOffset(undefined), 0);
  assert.equal(
    scrollOffset({ viewportY: 0 } as IBuffer),
    0,
    'an unknown buffer counts as following',
  );
});

test('scroll memory is bounded, drops the oldest first and forgets positions at the bottom', () => {
  assert.ok(SCROLL_MEMORY >= 12, 'covers every live session the server allows');
  const memory = createScrollMemory(2);
  // Only the text matters to the memory itself; a real anchor carries more fields.
  const anchor = (text: string) => ({ text }) as Anchor;
  memory.save('a', anchor('a'));
  memory.save('b', anchor('b'));
  memory.save('c', anchor('c'));
  assert.equal(memory.size, 2);
  assert.equal(memory.take('a'), null, 'the oldest entry was dropped');
  memory.save('b', null);
  assert.equal(memory.take('b'), null, 'following the bottom needs no entry');
  assert.deepEqual(memory.take('c'), { text: 'c' });
  assert.equal(memory.take('c'), null, 'taken once');
  memory.save(null, anchor('x'));
  assert.equal(memory.size, 0);
});

test('a remembered anchor stays small whatever the line length, and still finds its row', () => {
  const t = scrollHarness({ cols: 50 });
  t.view.attach('s1');
  t.replay(['x'.repeat(20000), ...lines(0, 9)])();
  t.buffer.viewportY = 3;
  assert.ok(JSON.stringify(t.view.readingAnchor()).length < 1000, 'a bounded prefix, not the line');
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(['x'.repeat(20000), ...lines(0, 29)])();
  assert.deepEqual(t.calls.toLine, [3], 'the fourth row of the long line, as left');
});

test('each session reopens on the line the reader left, however much output arrived meanwhile', () => {
  const t = scrollHarness();
  t.view.attach('s1');
  t.replay(lines(0, 119))();
  assert.deepEqual(t.calls.toLine, [], 'a first visit follows the bottom');
  assert.equal(t.states.includes(true), false);

  t.scrollTo('line 40');
  t.view.reportScroll();
  assert.equal(t.states.at(-1), true, 'scrolled up: Jump to latest is offered');
  // New output while scrolled up: xterm keeps the viewport; Piko never pulls the reader down.
  t.server().onOutput('more output');
  t.write(lines(120, 124));
  t.view.reportScroll();
  assert.equal(t.calls.bottom, 0, 'no scrollToBottom per output');
  assert.deepEqual(t.calls.toLine, []);
  assert.equal(t.top(), 'line 40');

  t.view.attach('s2');
  assert.equal(t.states.at(-1), false, 'the switch hides Jump to latest');
  const s2 = t.replay(lines(0, 79, 'other'));
  assert.deepEqual(t.calls.toLine, [], 'nothing moves before the snapshot is parsed');
  s2();
  assert.deepEqual(t.calls.toLine, [], 's2 opens at its bottom');

  // Twenty more lines arrived while s1 was away: still line 40, not twenty lines further down.
  t.view.attach('s1');
  t.replay(lines(0, 144))();
  assert.deepEqual(t.calls.toLine, [40]);
  assert.equal(t.top(), 'line 40');
  t.view.reportScroll();
  assert.equal(t.states.at(-1), true);
  t.view.scrollToBottom();
  assert.equal(t.calls.bottom, 1, 'Jump to latest uses xterm’s own scrollToBottom');
  assert.equal(t.states.at(-1), false);
});

test('a reconnect keeps the line through new output; stale flushes and a reader scrolling during replay win', () => {
  const t = scrollHarness();
  t.view.attach('s1');
  t.replay(lines(0, 299))();
  t.scrollTo('line 250');
  t.server().onState({ status: 'disconnected' });
  t.replay(lines(0, 329))();
  assert.deepEqual(t.calls.toLine, [250]);
  assert.equal(t.top(), 'line 250', 'the same line after a reconnect that brought 30 more');

  // A second replay before the first is parsed: the place is read from the real screen once, the
  // first (stale) flush moves nothing and the latest snapshot restores it.
  t.scrollTo('line 200');
  const first = t.replay(lines(0, 339));
  const second = t.replay(lines(0, 349));
  first();
  assert.deepEqual(t.calls.toLine, [250], 'a superseded flush never scrolls');
  second();
  assert.equal(t.top(), 'line 200');

  // A snapshot still parsing when the user switches away: its late flush moves nothing.
  t.scrollTo('line 220');
  const late = t.replay(lines(0, 359));
  t.view.attach('s2');
  late();
  assert.deepEqual(t.calls.toLine, [250, 200], 'a stale flush never scrolls the other session');
  const s2 = t.replay(lines(0, 39, 'other'));
  t.view.attach('s3');
  s2();
  assert.deepEqual(t.calls.toLine, [250, 200]);

  // Back to s1, but the reader scrolls before its snapshot is parsed: their scroll stands.
  t.view.attach('s1');
  const flush = t.replay(lines(0, 369));
  t.scrollTo('line 300');
  flush();
  assert.deepEqual(t.calls.toLine, [250, 200], 'manual scrolling during replay is not overridden');
  assert.equal(t.top(), 'line 300');

  // A relaunched process draws a new screen: a remembered place is dropped.
  t.view.attach('s2');
  t.view.forgetScroll('s1');
  t.view.attach('s1');
  t.replay(lines(0, 369))();
  assert.deepEqual(t.calls.toLine, [250, 200]);
  assert.equal(t.buffer.viewportY, t.buffer.baseY);
});

test('a trimmed scrollback keeps the line while retained, then shows the oldest retained line', () => {
  const t = scrollHarness({ scrollback: 50 });
  t.view.attach('s1');
  t.replay(lines(0, 39))();
  t.scrollTo('line 20');
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(lines(0, 69))();
  assert.equal(t.buffer.rows[0].text, 'line 16', 'the top sixteen lines were trimmed');
  assert.deepEqual(t.calls.toLine, [4]);
  assert.equal(t.top(), 'line 20');

  // Already trimmed when left and trimmed further meanwhile: found by content alone.
  t.scrollTo('line 40');
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(lines(0, 89))();
  assert.equal(t.top(), 'line 40');

  // Trimmed away: no other line is passed off as it; the reader stays at the oldest one kept.
  t.scrollTo('line 45');
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(lines(0, 139))();
  assert.equal(t.calls.toLine.at(-1), 0);
  assert.equal(t.top(), 'line 86');
  t.view.reportScroll();
  assert.equal(t.states.at(-1), true, 'still above the latest output');
});

test('a line no longer on the screen is never replaced by the same text elsewhere', () => {
  const t = scrollHarness();
  t.view.attach('s1');
  t.replay(lines(0, 119))();
  t.scrollTo('line 40');
  t.view.attach('s2');
  t.view.attach('s1');
  // Cleared and redrawn: "line 40" with its neighbours exists, but at another place in an
  // untrimmed buffer, so it cannot be the line the reader left.
  t.replay([...lines(30, 49), ...lines(0, 99, 'fresh')])();
  assert.deepEqual(t.calls.toLine, []);
  assert.equal(t.buffer.viewportY, t.buffer.baseY, 'follows the bottom');
  t.view.reportScroll();
  assert.equal(t.states.includes(true), false);
});

test('a replay at another width re-finds the same row of a wrapped line', () => {
  const t = scrollHarness();
  const entry = (i: number) =>
    `entry ${String(i).padStart(2, '0')} abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP`;
  const entries = (n: number) => Array.from({ length: n }, (_, i) => entry(i));
  const start = () => t.buffer.rows.findIndex((row) => row.text.startsWith('entry 12'));
  t.view.attach('s1');
  t.replay(entries(40))();
  // The third 20-column row of entry 12 at the top: 40 characters into that line.
  t.buffer.viewportY = start() + 2;
  assert.equal(t.top(), entry(12).slice(40, 60));
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(entries(50), 30)();
  assert.deepEqual(t.calls.toLine, [start() + 1], 'wider and grown: the row holding character 40');
  assert.equal(t.top(), entry(12).slice(30, 60));
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(entries(55), 12)();
  assert.equal(t.calls.toLine.at(-1), start() + 2, 'narrower: the row holding character 30');
  assert.equal(t.top(), entry(12).slice(24, 36));
});

test('repeated and blank lines are told apart by their neighbours, also after trimming', () => {
  const t = scrollHarness({ scrollback: 40 });
  const turns = (from: number, to: number) => {
    const out: string[] = [];
    for (let k = from; k <= to; k++) out.push('────', `turn ${k}`, '', 'same reply', '');
    return out;
  };
  t.view.attach('s1');
  t.replay(turns(0, 7))();
  // "same reply" of turn 6 at the top; every turn has the same reply.
  t.buffer.viewportY = 33;
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(turns(0, 9))();
  assert.equal(t.buffer.rows[0].text, 'turn 1', 'six lines trimmed');
  assert.deepEqual(t.calls.toLine, [27], 'not the nearer "same reply" of turn 7');
  assert.equal(t.top(), 'same reply');
  assert.equal(t.buffer.rows[t.buffer.viewportY - 2].text, 'turn 6');

  // A blank line at the top: the one below "turn 4", wherever trimming moved it.
  t.buffer.viewportY = t.buffer.rows.findIndex((row) => row.text === 'turn 4') + 1;
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(turns(0, 11))();
  assert.equal(t.top(), '');
  assert.equal(t.buffer.rows[t.buffer.viewportY - 1].text, 'turn 4');
});

test('the alternate screen is never scrolled, offered a jump or remembered', () => {
  const t = scrollHarness();
  t.view.attach('s1');
  t.replay(lines(0, 99))();
  t.scrollTo('line 10');
  t.view.attach('s2');
  t.replay(['s2'])();
  t.view.attach('s1');
  const alternate = t.replay(lines(0, 99));
  t.buffer.type = 'alternate';
  alternate();
  t.view.reportScroll();
  assert.deepEqual(t.calls.toLine, [], 'a full-screen TUI has no scrollback to restore');
  assert.equal(t.states.includes(true), false, 'no Jump to latest on the alternate screen');

  // Left while a TUI is open: nothing is remembered from the screen behind it.
  t.buffer.viewportY = 10;
  t.view.attach('s2');
  t.view.attach('s1');
  t.replay(lines(0, 99))();
  assert.deepEqual(t.calls.toLine, []);
  assert.equal(t.buffer.viewportY, t.buffer.baseY);
});

// xterm's own proportional scrollbar is kept visible for real scrollback; nothing else is drawn.
test('the scrollback bar follows the active buffer and the connection only', () => {
  type Position = Pick<IBuffer, 'type' | 'baseY' | 'viewportY'>;
  const normal = (baseY: number): Position => ({ type: 'normal', baseY, viewportY: baseY });
  const alternate: Position = { type: 'alternate', baseY: 40, viewportY: 0 };
  assert.equal(hasScrollback(normal(0), true), false, 'no range: no bar forced');
  assert.equal(hasScrollback(normal(40), true), true);
  assert.equal(callUnchecked(hasScrollback, alternate), false);
  assert.equal(hasScrollback(alternate, true), false);
  assert.equal(hasScrollback(normal(40), false), false, 'detached');
  assert.equal(hasScrollback(undefined, true), false);
});

function scrollbackHarness() {
  const reported: boolean[] = [],
    frames: FrameRequestCallback[] = [],
    events = new Map<string, () => void>(),
    wheels: Event[] = [];
  let callbacks: TerminalConnectOptions | undefined, term: Term | undefined;
  const live = () => need(term, 'the fake terminal');
  const on =
    (name: string): FakeEvent =>
    (handler) => {
      events.set(name, handler);
      return { dispose: () => events.delete(name) };
    };
  const screen: FakeScreen = {
    dispatchEvent: (event) => {
      wheels.push(event);
      return true;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200 }),
  };
  class Term {
    options: ITerminalOptions;
    cols = 80;
    rows = 24;
    modes: FakeModes = { mouseTrackingMode: 'none' };
    buffer: FakeBuffers = {
      active: { type: 'normal', baseY: 0, viewportY: 0, getLine: () => null },
      onBufferChange: on('buffer'),
    };
    onRender = on('render');
    onScroll = on('scroll');
    onResize = on('resize');
    onWriteParsed = on('parsed');
    constructor(options: ITerminalOptions = {}) {
      term = this;
      this.options = options;
    }
    loadAddon(addon: ITerminalAddon) {}
    open(parent: HTMLElement) {}
    onData(listener: (data: string) => void) {
      return { dispose() {} };
    }
    registerLinkProvider(provider: ILinkProvider) {
      return { dispose() {} };
    }
    write(data: string | Uint8Array, callback?: () => void) {
      callback?.();
    }
    reset() {
      this.buffer.active = { type: 'normal', baseY: 0, viewportY: 0, getLine: () => null };
    }
    focus() {}
    dispose() {}
  }
  globalThis.ResizeObserver = InertResizeObserver;
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  const view = new TerminalView(
    asHost({
      clientWidth: 0,
      clientHeight: 0,
      contains: () => false,
      querySelector: (s) => (s === '.xterm-screen' ? screen : null),
    }),
    {
      Terminal: Term as typeof Terminal,
      FitAddon: class {} as typeof FitAddon,
      api: {
        connect(id, options) {
          callbacks = options;
          return { input() {}, resize() {}, dispose() {} };
        },
      },
      onScrollback: (value) => reported.push(value),
    },
  );
  const show = (
    event: string,
    {
      type = 'normal',
      baseY = 0,
      mouse = 'none',
    }: { type?: IBuffer['type']; baseY?: number; mouse?: MouseMode } = {},
  ) => {
    live().buffer.active = { type, baseY, viewportY: baseY, getLine: () => null };
    live().modes = { mouseTrackingMode: mouse };
    events.get(event)?.();
    while (frames.length) need(frames.shift(), 'the queued frame')(0);
  };
  return { view, reported, events, wheels, show, server: () => serverOf(callbacks) };
}

test('the view reports scrollback on render, scroll and buffer switches, once per change', () => {
  const t = scrollbackHarness();
  assert.equal(t.events.has('parsed'), false, 'mouse modes are no longer watched');
  t.view.attach('s1');
  t.server().onState({ status: 'live' });
  t.show('scroll', { baseY: 30 });
  assert.deepEqual(t.reported, [true]);
  t.show('render', { baseY: 31 });
  assert.deepEqual(t.reported, [true], 'unchanged state is not re-reported');
  for (const mouse of ['none', 'x10', 'vt200', 'drag', 'any'] as const) {
    t.show('buffer', { type: 'alternate', mouse });
    assert.equal(t.reported.at(-1), false, `${mouse}: a full-screen CLI has no scrollback`);
  }
  t.show('buffer', { baseY: 30 });
  assert.equal(t.reported.at(-1), true);
  t.server().onState({ status: 'exited', exitCode: 0 });
  assert.equal(t.reported.at(-1), true, 'the stopped CLI’s history still scrolls natively');
  t.view.attach('s2');
  assert.equal(t.reported.at(-1), false, 'switching sessions drops the old screen’s bar');
  for (const name of ['wheel', 'forwardWheel', 'dispatchWheel', 'scrollControl'])
    assert.equal(name in t.view, false, `no ${name}: the wheel is xterm’s alone`);
  assert.deepEqual(t.wheels, [], 'Piko never synthesizes wheel events');
  t.view.dispose();
  assert.equal(t.reported.at(-1), false);
  assert.equal(t.events.size, 0, 'every listener is released');
});
