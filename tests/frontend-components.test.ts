import test from 'node:test';
import assert from 'node:assert/strict';
import { all, buttonOf, dialogOf, element, fieldOf, flush } from './support/dom.ts';
import { fakeSource, inspection, must, standIn } from './support/panel-fixtures.ts';
import type { SourceReply } from './support/panel-fixtures.ts';
import type { ILink, ILinkProvider } from '@xterm/xterm';
import type { Api } from '../extension/panel/api.ts';
import type { ViewOptions } from '../extension/panel/terminal.ts';
import type {
  Bootstrap,
  PanelStorage,
  Project,
  ProviderId,
  ServerEvent,
  Skill,
  SourceChangeArgs,
  TerminalError,
  TerminalStatus,
} from '../extension/panel/types.ts';

const { createApp, isProxy, nextTick } = await import('vue');
const { default: App } = await import('../extension/panel/App.vue');
const { PIKO, createPiko } = await import('../extension/panel/stores/piko.ts');
const { createSkills } = await import('../extension/panel/stores/skills.ts');
const { createSource } = await import('../extension/panel/stores/source.ts');
const { createConfirm } = await import('../extension/panel/stores/confirm.ts');
const { createWorkspace } = await import('../extension/panel/stores/workspace.ts');
const { createRunner } = await import('../extension/panel/stores/runner.ts');
const { createFeedback } = await import('../extension/panel/stores/feedback.ts');

// What the service API hands the panel, exactly as `api.ts` types its replies.
type ApiBoot = Awaited<ReturnType<Api['bootstrap']>>;
type ApiSession = ApiBoot['sessions'][number];
type ApiProvider = ApiBoot['providers'][number];
type ApiProject = ApiBoot['projects'][number];
type ApiSelection = Awaited<ReturnType<Api['selections']>>[number];
type ContextReply = Awaited<ReturnType<Api['browserContext']>>;
type CaptureReply = Awaited<ReturnType<Api['browser']>>;
type InterruptReply = Awaited<ReturnType<Api['interrupt']>>;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

// A public-API-shaped xterm buffer: rows of narrow cells, optional soft wraps.
interface FakeCell {
  getChars(): string;
  getWidth(): number;
}
interface FakeLine {
  isWrapped: boolean;
  length: number;
  getCell(x: number): FakeCell | undefined;
  translateToString?(): string;
}
interface FakeBuffer {
  type?: string;
  viewportY?: number;
  baseY?: number;
  getLine(y: number): FakeLine | null | undefined;
}
function textBuffer(
  rows: Array<string | { text: string; wrapped?: boolean }>,
  {
    viewportY = 0,
    baseY = viewportY,
    type = 'normal',
  }: { viewportY?: number; baseY?: number; type?: string } = {},
): FakeBuffer {
  const lines = rows.map((row): FakeLine => {
    const { text, wrapped = false }: { text: string; wrapped?: boolean } =
      typeof row === 'string' ? { text: row } : row;
    const cells = [...text].map((ch) => ({ getChars: () => ch, getWidth: () => 1 }));
    return {
      isWrapped: wrapped,
      length: cells.length,
      getCell: (x) => cells[x],
      translateToString: () => text,
    };
  });
  return { type, viewportY, baseY, getLine: (y) => lines[y] };
}

// Observers still connected are kept with their targets, so a test can report a resize.
class FakeResizeObserver {
  callback: ResizeObserverCallback;
  targets: Element[] = [];
  constructor(callback: ResizeObserverCallback) {
    observers.created++;
    this.callback = callback;
  }
  observe(target: Element) {
    this.targets.push(target);
    observers.live.add(this);
  }
  unobserve() {}
  disconnect() {
    observers.disconnected++;
    observers.live.delete(this);
  }
}
let observers = { created: 0, disconnected: 0, live: new Set<FakeResizeObserver>() };
globalThis.ResizeObserver = FakeResizeObserver;

// Fake xterm classes, injected like the bundled ones; they render one .xterm-screen node.
function fakeXterm() {
  const instances: Terminal[] = [];
  class Terminal {
    cols = 80;
    rows = 24;
    disposed = false;
    providers: ILinkProvider[] = [];
    renders = new Set<(event: { start: number; end: number }) => void>();
    bottoms = 0;
    buffer: { active: FakeBuffer } = { active: textBuffer([]) };
    screen: HTMLElement | null = null;
    type: ((data: string) => void) | null = null;
    modes: { mouseTrackingMode: string } | undefined = undefined;
    constructor() {
      instances.push(this);
    }
    loadAddon(addon: FitAddon) {
      addon.term = this;
    }
    open(host: HTMLElement) {
      const screen = document.createElement('div');
      this.screen = screen;
      screen.className = 'xterm-screen';
      screen.tabIndex = 0;
      host.append(screen);
    }
    onData(handler: (data: string) => void) {
      this.type = handler;
      return { dispose() {} };
    }
    registerLinkProvider(provider: ILinkProvider) {
      this.providers.push(provider);
      return { dispose() {} };
    }
    onRender(callback: (event: { start: number; end: number }) => void) {
      this.renders.add(callback);
      return { dispose: () => this.renders.delete(callback) };
    }
    // Test helper: the screen shows `buffer` and xterm reports a render.
    show(buffer: FakeBuffer) {
      this.buffer.active = buffer;
      for (const callback of this.renders) callback({ start: 0, end: this.rows - 1 });
    }
    write(_data: string, callback?: () => void) {
      callback?.();
    }
    reset() {}
    scrollToBottom() {
      this.bottoms++;
      this.buffer.active.viewportY = this.buffer.active.baseY;
      for (const callback of this.renders) callback({ start: 0, end: this.rows - 1 });
    }
    focus() {
      must(this.screen, 'the fake terminal was never opened').focus();
    }
    dispose() {
      this.disposed = true;
    }
  }
  class FitAddon {
    term: Terminal | null = null;
    fit() {}
  }
  return { instances, Terminal, FitAddon };
}

const session = (id: string, extra: Partial<ApiSession> = {}): ApiSession => ({
  id,
  provider: 'claude',
  projectId: 'p1',
  title: 'chat ' + id,
  status: 'live',
  createdAt: new Date().toISOString(),
  ...extra,
});
// A stored capture as the service returns it.
const captured = (fields: Pick<ApiSelection, 'id' | 'label' | 'kind'>): ApiSelection => ({
  createdAt: new Date().toISOString(),
  ...fields,
});

const CLAUDE: ApiProvider = {
  id: 'claude',
  name: 'Claude Code',
  path: '',
  version: '',
  available: true,
};
const PROJECTS: ApiProject[] = [
  { id: 'p1', name: 'site', path: '/x/site', kind: 'project' },
  { id: 'h1', name: 'landing.html', path: '/x/landing', kind: 'html' },
];
const OK: { ok: true } = { ok: true };

// One attached terminal socket, as the fake server sees it.
interface FakeConnection {
  id: string;
  onState: (state: TerminalStatus) => void;
  onOutput: (data: string) => void;
  onError: (error: TerminalError) => void;
  disposed: number;
  inputs: string[];
}
// Requests the tests answer by hand; each holds the resolver of the latest such request.
interface Pending {
  interrupt?: (reply: InterruptReply) => void;
  browser?: (reply: CaptureReply) => void;
  createSession?: (reply: ApiSession) => void;
  resumeSession?: (reply: ApiSession) => void;
}
// A recording fake of the whole service API. Calls the tests exercise are recorded; the rest
// answer with an empty success.
function fakeServer({
  sessions = [],
  providers = [CLAUDE],
}: { sessions?: ApiSession[]; providers?: ApiProvider[] } = {}) {
  const calls: Array<[string, ...unknown[]]> = [],
    connections: FakeConnection[] = [],
    listeners = new Set<(event: ServerEvent) => void>(),
    pending: Pending = {},
    context: { reply: ContextReply } = {
      reply: { ready: true, state: 'ready', pickerCancel: true },
    };
  let unsubscribed = 0;
  const boot = () =>
    structuredClone<ApiBoot>({
      providers,
      projects: PROJECTS,
      sessions,
      settings: { defaultProvider: 'claude' },
      browser: { connected: true },
    });
  const api: Api = {
    bootstrap: async () => {
      calls.push(['bootstrap']);
      return boot();
    },
    pickProject: async () => {
      calls.push(['pickProject']);
      return structuredClone(PROJECTS[0]);
    },
    removeProject: async () => OK,
    settings: async () => boot(),
    selections: async (sessionId) => {
      const known: ApiSelection[] = [
        {
          id: ID,
          label: 'button · Save',
          kind: 'pick',
          reference: '[Element:1]',
          createdAt: new Date().toISOString(),
          image: 'https://example.com/not-a-data-url.png',
          details: { selector: 'button' },
        },
      ];
      return sessionId === 's2' ? [] : known;
    },
    interrupt: (id, activityId) => {
      calls.push(['interrupt', id, activityId]);
      return new Promise<InterruptReply>((resolve) => {
        pending.interrupt = resolve;
      });
    },
    closeSession: async (id) => {
      calls.push(['closeSession', id]);
      return OK;
    },
    reconnectSession: async () => OK,
    preview: async () => ({ url: '' }),
    exportWorkspace: async () => ({ url: '' }),
    skills: async () => [],
    toggleSkill: async () => [],
    saveSkill: async () => [],
    deleteSkill: async () => [],
    pickFiles: async () => ({}),
    dragStart: async (id) => {
      calls.push(['dragStart', id]);
      return { dragToken: 'token-1' };
    },
    dropPaths: async (id, token, items) => {
      calls.push(['dropPaths', id, token, items]);
      return { message: 'paths added' };
    },
    dropFiles: async (id) => {
      calls.push(['dropFiles', id]);
      return {};
    },
    source: fakeSource(async (projectId, action) => {
      calls.push(['source', projectId, action]);
      return inspection({ linking: { state: 'not-configured' } });
    }),
    // The server's own view of this session's tab binding; tests swap it via `context`.
    browserContext: async (id) => {
      calls.push(['browserContext', id]);
      return structuredClone(context.reply);
    },
    prepareLegacy: async () => {},
    releaseLegacy: async () => {},
    cancelSelection: async () => true,
    browser: (action, id) => {
      calls.push(['browser', action, id]);
      return new Promise<CaptureReply>((resolve) => {
        pending.browser = resolve;
      });
    },
    saveBug: async () => captured({ id: ID, label: 'bug capture', kind: 'bug' }),
    addSelection: async (id, selectionId) => {
      calls.push(['addSelection', id, selectionId]);
      return {};
    },
    createSession: (options) => {
      calls.push(['createSession', options.provider, options.projectId]);
      return new Promise<ApiSession>((resolve) => {
        pending.createSession = resolve;
      });
    },
    resumeSession: (id) => {
      calls.push(['resumeSession', id]);
      return new Promise<ApiSession>((resolve) => {
        pending.resumeSession = resolve;
      });
    },
    connect(id, { onState = () => {}, onOutput = () => {}, onError = () => {} }) {
      const connection: FakeConnection = {
        id,
        onState,
        onOutput,
        onError,
        disposed: 0,
        inputs: [],
      };
      connections.push(connection);
      return {
        input: (data: string) => connection.inputs.push(data),
        resize() {},
        dispose: () => connection.disposed++,
      };
    },
    subscribe(callback) {
      listeners.add(callback);
      return () => {
        unsubscribed++;
        listeners.delete(callback);
      };
    },
  };
  return {
    api,
    calls,
    connections,
    pending,
    context,
    emit: (event: ServerEvent) => listeners.forEach((callback) => callback(event)),
    unsubscribed: () => unsubscribed,
  };
}

// Every app is unmounted after its test, even when an assertion fails first.
const mounted = new Set<{ unmount(): void }>();
test.afterEach(() => {
  for (const app of mounted) app.unmount();
  mounted.clear();
});

async function mountApp({
  sessions = [],
  stored = {},
  providers,
  lastFolder = null,
}: {
  sessions?: ApiSession[];
  stored?: Record<string, string>;
  providers?: ApiProvider[];
  lastFolder?: string | null;
} = {}) {
  observers = { created: 0, disconnected: 0, live: new Set<FakeResizeObserver>() };
  const backing = new Map<string, string>(Object.entries(stored));
  const storage: PanelStorage = {
    get: (key) => backing.get(key) ?? null,
    set: (key, value) => {
      if (value == null) backing.delete(key);
      else backing.set(key, value);
    },
  };
  const xterm = fakeXterm(),
    server = fakeServer({ sessions, providers });
  const shared: PanelStorage = {
    get: () => lastFolder,
    set: (_key, value) => {
      lastFolder = value;
    },
  };
  const piko = createPiko({
    api: server.api,
    storage,
    shared,
    // The one place the fake classes stand in for xterm's.
    xterm: standIn<Pick<ViewOptions, 'Terminal' | 'FitAddon'>>(xterm, ['Terminal', 'FitAddon']),
  });
  const host = document.createElement('div');
  document.body.append(host);
  const app = createApp(App).provide(PIKO, piko);
  app.mount(host);
  mounted.add(app);
  await flush();
  await flush();
  // `$` is the element a test acts on (a missing one fails the test); `find` may be null.
  const $ = (selector: string) => element(host, selector);
  const find = (selector: string) => host.querySelector(selector);
  const unmount = () => {
    mounted.delete(app);
    app.unmount();
  };
  return { app: { unmount }, host, piko, xterm, server, backing, $, find };
}
type Mounted = Awaited<ReturnType<typeof mountApp>>;
type FakeTerminal = Mounted['xterm']['instances'][number];

// The links xterm would be given for one buffer row (1-based), and a click on one of them.
function linksAt(term: FakeTerminal, row: number): ILink[] {
  const replies: Array<ILink[] | undefined> = [];
  term.providers[0].provideLinks(row, (links) => replies.push(links));
  return replies[0] ?? [];
}
const activate = (link: ILink) => link.activate(new MouseEvent('click'), link.text);

test('a fresh tab remembers the folder but not another terminal', async () => {
  const t = await mountApp({ lastFolder: 'p1' });
  assert.equal(t.piko.workspace.state.projectId, 'p1');
  assert.equal(t.backing.get('project'), 'p1');
  assert.equal(t.piko.session.state.sessionId, null);
  assert.equal(t.server.connections.length, 0);
});

test('missing remembered folder offers saved folders without opening Finder', async () => {
  const t = await mountApp({ lastFolder: 'gone' });
  assert.equal(t.piko.workspace.state.projectId, null);
  assert.match(t.$('#choices .choice').textContent, /Open site/);
  t.$('#project-button').click();
  await flush();
  assert.equal(t.$('#project-menu').hidden, false);
  assert.ok(!t.server.calls.some(([name]) => name === 'pickProject'));
  t.$('#project-menu .menu-item').click();
  await flush();
  assert.equal(t.piko.workspace.state.projectId, 'p1');
  assert.equal(t.server.connections.length, 0);
});
const live = (activityId: number, canInterrupt = true): TerminalStatus => ({
  status: 'live',
  canInterrupt,
  activityId,
});
const key = (name: string, init: KeyboardEventInit = {}) =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, ...init }));

test('one xterm instance and terminal node survive overlays, status updates, refreshes and reconnects', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  assert.equal(t.$('#app').dataset.session, 's1', 'this tab’s live chat is restored');
  assert.equal(t.xterm.instances.length, 1);
  const host = t.$('#terminal'),
    screen = host.querySelector('.xterm-screen');
  const connection = t.server.connections[0];
  connection.onState({ status: 'replaying' });
  connection.onOutput('Mock CLI');
  connection.onState(live(1));
  await nextTick();
  assert.equal(t.$('#term-status').hidden, true);
  assert.equal(buttonOf(t.$('#stop-button')).disabled, false);

  t.$('#settings-button').click();
  await flush();
  assert.equal(t.$('#settings').hidden, false);
  assert.equal(t.$('#terminal-view').inert, true, 'the terminal stays mounted under the overlay');
  key('Escape');
  await flush();
  assert.equal(t.$('#settings').hidden, true);
  assert.equal(document.activeElement, screen, 'closing returns focus to the terminal');
  t.$('#conversations-button').click();
  await flush();
  assert.ok(t.$('#sessions'), 'Conversations opens over the terminal');
  assert.equal(t.$('#terminal-view').inert, true);
  assert.equal(t.$('#terminal'), host, 'the same terminal host under the drawer');
  t.$('#sessions-close').click();
  await flush();
  assert.equal(document.activeElement, screen, 'closing Conversations returns to the terminal');

  t.server.emit({ type: 'sessions' });
  await wait(150);
  await flush();
  assert.ok(t.server.calls.filter(([name]) => name === 'bootstrap').length >= 2, 'refreshed');
  connection.onState({ status: 'disconnected' });
  await nextTick();
  assert.match(t.$('#term-status').textContent, /connection lost/);
  connection.onState({ status: 'replaying' });
  connection.onState(live(2, false));
  await nextTick();
  assert.equal(t.$('#term-status').hidden, true);

  assert.equal(t.$('#terminal'), host);
  assert.equal(host.children.length, 1);
  assert.equal(host.querySelector('.xterm-screen'), screen);
  assert.equal(t.xterm.instances.length, 1, 'never recreated');
  assert.equal(t.server.connections.length, 1, 'never re-attached by UI updates');
  assert.equal(t.$('#app').dataset.session, 's1', 'refresh and reconnect keep the chat');
  const slot = t.piko.session.terminal;
  assert.equal(isProxy(slot), false);
  assert.equal(isProxy(slot.view), false);
  assert.equal(isProxy(must(slot.view).term), false, 'Vue never proxies the xterm object');
  t.app.unmount();
});

test('rapid Stop clicks send one interrupt for the shown activity; stale busy state keeps it off', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  const connection = t.server.connections[0];
  connection.onState(live(3));
  await nextTick();
  const stop = buttonOf(t.$('#stop-button'));
  stop.click();
  stop.click();
  assert.deepEqual(
    t.server.calls.filter(([name]) => name === 'interrupt'),
    [['interrupt', 's1', 3]],
  );
  await nextTick();
  assert.equal(stop.disabled, true);
  assert.match(must(stop.dataset.tipNote), /Stopping/);
  connection.onState(live(3));
  await nextTick();
  assert.equal(stop.disabled, true, 'a repeated busy message for the same activity is stale');
  must(t.server.pending.interrupt)({ ok: true, interrupted: true });
  await flush();
  connection.onState(live(3, false));
  await nextTick();
  assert.match(must(stop.dataset.tipNote), /idle/);
  assert.equal(connection.inputs.join(''), '', 'the UI never types Escape, Enter or Ctrl+C itself');
  t.app.unmount();
});

test('a real unmount removes listeners, timers and sockets but never closes the PTY', async () => {
  type Listener = EventListenerOrEventListenerObject;
  const listeners = new Set<string>(),
    intervals = new Set<unknown>(),
    listenerIds = new Map<Listener, number>();
  const add = document.addEventListener,
    remove = document.removeEventListener,
    setI = globalThis.setInterval,
    clearI = globalThis.clearInterval;
  const id = (type: string, fn: Listener, options?: boolean | EventListenerOptions) =>
    `${type}|${typeof options === 'boolean' ? options : !!options?.capture}|${listenerIds.get(fn) ?? listenerIds.set(fn, listenerIds.size).get(fn)}`;
  // The recording wrappers are installed untyped: each has one signature, the originals several.
  Reflect.set(
    document,
    'addEventListener',
    function (
      this: Document,
      type: string,
      fn: Listener,
      options?: boolean | AddEventListenerOptions,
    ) {
      listeners.add(id(type, fn, options));
      return add.call(this, type, fn, options);
    },
  );
  Reflect.set(
    document,
    'removeEventListener',
    function (this: Document, type: string, fn: Listener, options?: boolean | EventListenerOptions) {
      listeners.delete(id(type, fn, options));
      return remove.call(this, type, fn, options);
    },
  );
  Reflect.set(globalThis, 'setInterval', (...args: Parameters<typeof setInterval>) => {
    const handle = setI(...args);
    intervals.add(handle);
    return handle;
  });
  Reflect.set(globalThis, 'clearInterval', (handle: Parameters<typeof clearInterval>[0]) => {
    intervals.delete(handle);
    return clearI(handle);
  });
  try {
    const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
    t.server.connections[0].onState(live(1, false));
    await nextTick();
    assert.ok(listeners.size >= 4, 'menus, shortcuts and drop guards listen on the document');
    assert.deepEqual([...intervals], [], 'no Piko elapsed clock ticks in the footer');
    assert.equal(t.find('#elapsed, [role="timer"]'), null, 'no Piko timer in the footer');
    assert.ok(t.$('#stop-button'), 'Stop stays');
    t.app.unmount();
    assert.deepEqual([...listeners], [], 'every document listener removed');
    assert.deepEqual([...intervals], [], 'every interval cleared');
    assert.equal(t.server.unsubscribed(), 1, 'event subscription closed');
    assert.equal(t.server.connections[0].disposed, 1, 'terminal socket closed');
    assert.equal(t.xterm.instances[0].disposed, true);
    assert.equal(observers.disconnected, observers.created, 'ResizeObserver disconnected');
    assert.ok(!t.server.calls.some(([name]) => name === 'closeSession'), 'the PTY keeps running');
  } finally {
    document.addEventListener = add;
    document.removeEventListener = remove;
    globalThis.setInterval = setI;
    globalThis.clearInterval = clearI;
  }
});

const folderTransfer = (name: string) => ({
  types: ['Files'],
  files: [],
  items: [
    {
      kind: 'file',
      getAsFile() {
        throw new Error('folder read as a file');
      },
      webkitGetAsEntry: () => ({ isDirectory: true, isFile: false, name }),
    },
  ],
});
function drag(target: Element, type: string, transfer: object) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

test('a folder dropped on the live terminal goes in once as its native path; elsewhere it never navigates', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  const view = t.$('#terminal-view');
  assert.equal(drag(view, 'dragover', folderTransfer('src')), true);
  await nextTick();
  assert.equal(t.$('#drop-zone').hidden, false);
  assert.equal(drag(view, 'drop', folderTransfer('src')), true);
  await flush();
  await flush();
  assert.deepEqual(
    t.server.calls.filter(([name]) => name.startsWith('drop') || name === 'dragStart'),
    [
      ['dragStart', 's1'],
      ['dropPaths', 's1', 'token-1', [{ name: 'src', kind: 'directory' }]],
    ],
  );
  assert.equal(t.$('#drop-zone').hidden, true);
  assert.equal(t.server.connections[0].inputs.length, 0, 'no Enter, no typing');

  assert.equal(drag(t.$('#home'), 'drop', folderTransfer('other')), true, 'stray drop cancelled');
  await nextTick();
  assert.match(t.$('#error-text').textContent, /Drop files or folders onto the terminal/);
  assert.equal(t.server.calls.filter(([name]) => name === 'dragStart').length, 1);
  t.app.unmount();
});

test('an older service can still pick an element or region, but not capture frames', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  t.server.context.reply = { ready: true, state: 'ready' };
  await flush();
  for (const action of ['pick', 'region']) {
    t.$('[data-browser="' + action + '"]').click();
    await flush();
    assert.ok(t.server.calls.some(([name, op]) => name === 'browser' && op === action));
    must(t.server.pending.browser)({ message: 'Selection cancelled.' });
    await flush();
  }
  t.$('[data-browser="frames"]').click();
  await flush();
  assert.match(t.$('#error-text').textContent, /Animation frames require/);
  t.app.unmount();
});

test('a capture that finishes after a terminal switch is inserted nowhere', async () => {
  const t = await mountApp({
    sessions: [session('s1'), session('s2')],
    stored: { session: 's1' },
  });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  t.$('[data-browser="region"]').click();
  await flush();
  assert.ok(t.server.pending.browser, 'the capture is in flight before the switch');
  t.piko.session.openSession('s2');
  await flush();
  must(t.server.pending.browser)({
    selection: captured({ id: ID, label: 'region 10×10', kind: 'region' }),
  });
  await flush();
  assert.ok(!t.server.calls.some(([name]) => name === 'addSelection'));
  assert.match(t.$('#flash').textContent, /Selection cancelled/);
  assert.equal(t.xterm.instances.length, 1, 'the switch reused the terminal');
  t.app.unmount();
});

test('Exit asks in the in-page dialog; cancel keeps the CLI, confirm closes it once', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  t.$('#more-button').click();
  await flush();
  assert.match(t.$('#close-button').textContent, /Exit CLI/);
  t.$('#close-button').click();
  await flush();
  const dialog = dialogOf(t.$('#confirm-dialog'));
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /not verified that this conversation can be resumed/);
  assert.equal(document.activeElement, t.$('#confirm-cancel'));
  t.$('#confirm-cancel').click();
  await flush();
  assert.equal(dialog.open, false);
  assert.ok(!t.server.calls.some(([name]) => name === 'closeSession'));
  t.$('#more-button').click();
  await flush();
  t.$('#close-button').click();
  await flush();
  t.$('#confirm-ok').click();
  await flush();
  assert.deepEqual(
    t.server.calls.filter(([name]) => name === 'closeSession'),
    [['closeSession', 's1']],
  );
  t.app.unmount();
});

test('a piko://selection link opens read-only details; non-data images are never shown', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const term = t.xterm.instances[0];
  const text = 'ref piko://selection/' + ID;
  const cells = [...text].map((ch) => ({ getChars: () => ch, getWidth: () => 1 }));
  term.buffer = {
    active: {
      getLine: (y) =>
        y === 0 ? { isWrapped: false, length: cells.length, getCell: (x) => cells[x] } : null,
    },
  };
  const links = linksAt(term, 1);
  activate(links[0]);
  await flush();
  await flush();
  assert.equal(dialogOf(t.$('#selection-dialog')).open, true);
  assert.equal(t.$('#selection-title').textContent, 'button · Save');
  assert.equal(t.$('#selection-image').hidden, true);
  assert.equal(t.$('#selection-image').getAttribute('src'), null);
  const rows = all(t.$('#selection-details'), '[role="treeitem"]');
  assert.equal(rows[0].getAttribute('aria-expanded'), 'true', 'the root object is open');
  assert.equal(element(rows[1], '.json-key').textContent, 'selector');
  assert.equal(element(rows[1], '.json-value').textContent, '"button"');
  t.$('#selection-close').click();
  await flush();
  assert.equal(t.piko.session.selection.value, null);
  assert.equal(t.server.connections[0].inputs.length, 0);
  t.app.unmount();
});

// A stored Piko skill with only the fields a test cares about spelled out.
const skill = (id: string, enabled: boolean): Skill => ({
  id,
  name: id,
  instructions: 'x',
  enabled,
  scope: 'Piko',
  path: '',
  content: '',
});

test('skills: a reply from before a settings reset is ignored; a toggle is sent once while saving', async () => {
  const loads: Array<(list: Skill[]) => void> = [],
    toggles: Array<{ id: string; enabled: boolean; resolve: (list: Skill[]) => void }> = [];
  const skills = createSkills({
    api: {
      skills: () => new Promise<Skill[]>((resolve) => loads.push(resolve)),
      toggleSkill: (id, enabled) =>
        new Promise<Skill[]>((resolve) => toggles.push({ id, enabled, resolve })),
      // Never asked here: nothing is added in this test.
      saveSkill: async () => [],
    },
  });
  // Read afresh each time: the list is replaced by every reply.
  const list = () => must(skills.state.list, 'the skill list has not loaded');
  skills.load();
  skills.load();
  assert.equal(loads.length, 1, 'one request while loading');
  skills.reset();
  skills.load();
  loads[0]([skill('stale', true)]);
  await flush();
  assert.equal(skills.state.list, null, 'the stale reply is dropped');
  loads[1]([skill('fresh', true)]);
  await flush();
  assert.deepEqual(
    list().map((s) => s.id),
    ['fresh'],
  );
  const fresh = list()[0];
  skills.toggle(fresh);
  skills.toggle(fresh);
  assert.deepEqual(
    toggles.map(({ id, enabled }) => [id, enabled]),
    [['fresh', false]],
  );
  toggles[0].resolve([skill('fresh', false)]);
  await flush();
  assert.equal(skills.state.saving.size, 0);
  assert.match(skills.footer.value.status, /0\/1 Piko skill enabled/);
});

test('source: inspections are deduplicated, forgotten projects drop late replies, changes need confirmation', async () => {
  const calls: Array<[string, string, SourceChangeArgs | undefined]> = [],
    replies: Array<(reply: SourceReply) => void> = [];
  const confirm = createConfirm();
  // The real notice store, with the notice itself (and its 3s timer) left out.
  const feedback = createFeedback();
  feedback.flash = () => {};
  const source = createSource({
    api: {
      source: fakeSource((projectId, action, args) => {
        calls.push([projectId, action, args]);
        return action === 'inspect'
          ? new Promise<SourceReply>((resolve) => replies.push(resolve))
          : Promise.resolve<SourceReply>({ message: 'ok' });
      }),
    },
    confirm,
    feedback,
  });
  const p: Project = { id: 'p1', name: 'site', path: '/x/site', kind: 'project' };
  source.toggleExpanded(p);
  source.inspect('p1');
  assert.equal(calls.length, 1, 'no second inspect while one runs');
  source.forget('p1');
  replies[0](inspection({ linking: { state: 'enabled' } }));
  await flush();
  assert.equal(source.state.entries.has('p1'), false, 'late reply for a removed project dropped');

  const container = { id: 'a'.repeat(64), name: 'site-web-1', attached: false };
  const cancelled = source.activateDocker(p, container);
  assert.match(must(confirm.request.value).lines.join(' '), /site-web-1/);
  confirm.settle(false);
  await cancelled;
  assert.equal(calls.filter(([, action]) => action === 'docker').length, 0, 'cancel sends nothing');
  const accepted = source.activateDocker(p, container);
  confirm.settle(true);
  await accepted;
  assert.deepEqual(
    calls.find(([, action]) => action === 'docker'),
    ['p1', 'docker', { container: container.id, confirm: true }],
  );
});

// A workspace over a controllable API: every bootstrap/settings call waits for its own reply.
function controlledWorkspace() {
  const replies: Array<{
    kind: string;
    resolve: (boot: Bootstrap) => void;
    reject: (error: Error) => void;
  }> = [];
  const pending = (kind: string) => () =>
    new Promise<Bootstrap>((resolve, reject) => replies.push({ kind, resolve, reject }));
  const feedback = createFeedback();
  const workspace = createWorkspace({
    api: {
      bootstrap: pending('bootstrap'),
      settings: pending('settings'),
      // Never asked in these tests.
      pickProject: async () => null,
      removeProject: async () => undefined,
      preview: async () => ({ url: '' }),
      exportWorkspace: async () => ({ url: '' }),
    },
    storage: { get: () => null, set() {} },
    runner: createRunner(feedback),
    feedback,
    confirm: createConfirm(),
  });
  const boot = (name: string, defaultProvider: ProviderId = 'claude'): Bootstrap => ({
    providers: [{ id: 'claude', name: 'Claude Code', path: '', version: '', available: true }],
    projects: [{ id: name, name, path: '/x/' + name, kind: 'project' }],
    sessions: [],
    settings: { defaultProvider },
    browser: { connected: false },
  });
  const names = () => workspace.projects.value.map((p) => p.id);
  return { workspace, feedback, replies, boot, names };
}

test('workspace: an older bootstrap reply never overwrites a newer one', async () => {
  const { workspace, replies, boot, names } = controlledWorkspace();
  const first = workspace.refresh(),
    second = workspace.refresh();
  replies[1].resolve(boot('newer'));
  await second;
  replies[0].resolve(boot('older'));
  await first;
  assert.deepEqual(names(), ['newer']);
});

test('workspace: a settings reply wins over an older refresh; a later refresh wins over both', async () => {
  const { workspace, feedback, replies, boot, names } = controlledWorkspace();
  const stale = workspace.refresh();
  const saved = workspace.saveSetting({ defaultProvider: 'claude' }, 'Default provider: claude.');
  replies[1].resolve(boot('saved'));
  await saved;
  assert.equal(feedback.notice.value, 'Default provider: claude.');
  replies[0].resolve(boot('stale'));
  await stale;
  assert.deepEqual(names(), ['saved'], 'the older refresh is dropped');

  const pendingSave = workspace.saveSetting({ claudePath: '' }, 'claude path saved and checked.');
  const fresh = workspace.refresh();
  replies[3].resolve(boot('fresh'));
  await fresh;
  replies[2].resolve(boot('superseded'));
  await pendingSave;
  assert.deepEqual(names(), ['fresh'], 'a settings reply older than a refresh is dropped');
  assert.equal(
    feedback.notice.value,
    'claude path saved and checked.',
    'a successful save is still reported',
  );
  feedback.dispose();
});

test('workspace: an older reply arriving while a newer refresh is pending is ignored', async () => {
  const { workspace, replies, boot, names } = controlledWorkspace();
  const first = workspace.refresh();
  workspace.state.projectId = 'new';
  const second = workspace.refresh();
  replies[0].resolve({ ...boot('old'), projects: [] });
  await first;
  assert.equal(workspace.state.projectId, 'new', 'the superseded reply cleared nothing');
  replies[1].resolve(boot('new'));
  await second;
  assert.deepEqual(names(), ['new']);
  assert.equal(workspace.project.value?.id, 'new');
});

test('workspace: after dispose refresh calls no API and applyBoot is ignored', async () => {
  const { workspace, replies, boot, names } = controlledWorkspace();
  workspace.dispose();
  await workspace.refresh();
  assert.equal(replies.length, 0, 'no request after dispose');
  workspace.applyBoot(boot('late'));
  assert.deepEqual(names(), []);
});

test('workspace: after dispose replies and scheduled refreshes do nothing', async () => {
  const { workspace, replies, boot, names } = controlledWorkspace();
  const pending = workspace.refresh();
  workspace.dispose();
  replies[0].resolve(boot('late'));
  await pending;
  assert.deepEqual(names(), [], 'late reply ignored');
  workspace.scheduleRefresh();
  await wait(160);
  assert.equal(replies.length, 1, 'no timer is created after dispose');
});

test('after a real unmount pending captures, launches, opens and confirmations have no effect', async () => {
  const t = await mountApp({
    sessions: [session('s1'), session('s2')],
    stored: { session: 's1' },
  });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  t.$('[data-browser="region"]').click();
  const closing = t.piko.session.closeSession();
  await flush();
  assert.equal(dialogOf(t.$('#confirm-dialog')).open, true);
  const noticeAtUnmount = t.piko.feedback.notice.value;
  t.app.unmount();
  await closing;
  must(t.server.pending.browser)({
    selection: captured({ id: ID, label: 'region 10×10', kind: 'region' }),
  });
  await flush();
  assert.ok(!t.server.calls.some(([name]) => name === 'addSelection'), 'nothing inserted');
  assert.ok(!t.server.calls.some(([name]) => name === 'closeSession'), 'confirmation answered no');
  assert.equal(t.piko.feedback.notice.value, noticeAtUnmount, 'no notice after unmount');

  t.piko.session.openSession('s2');
  t.piko.session.startSession();
  t.server.emit({ type: 'sessions' });
  await wait(160);
  await flush();
  assert.equal(t.server.connections.length, 1, 'no reopen after unmount');
  assert.equal(t.xterm.instances.length, 1, 'no terminal recreated after unmount');
  assert.ok(!t.server.calls.some(([name]) => name === 'createSession'), 'nothing launched');
  assert.equal(
    t.server.calls.filter(([name]) => name === 'bootstrap').length,
    1,
    'no refresh timer after unmount',
  );
  assert.equal(t.backing.get('session'), 's1', 'a reload still restores this tab’s chat');
  assert.ok(!t.server.calls.some(([name]) => name === 'closeSession'), 'the PTY keeps running');
});

test('a launch whose reply arrives after unmount opens nothing', async () => {
  const t = await mountApp({ sessions: [], stored: { project: 'p1' } });
  t.$('#choices .choice').click();
  await flush();
  assert.ok(
    t.server.calls.some(([name]) => name === 'createSession'),
    'launch requested',
  );
  t.app.unmount();
  must(t.server.pending.createSession)(session('s9'));
  await flush();
  await flush();
  assert.equal(t.server.connections.length, 0, 'never attached');
  assert.equal(t.backing.get('session'), undefined, 'not remembered either');
  assert.equal(t.piko.feedback.error.value, null, 'no error surfaced from the unmounted panel');
});

// Cell geometry happy-dom cannot lay out: 10×20px cells, the screen 10px/8px into the view.
const rect = (left: number, top: number, width: number, height: number): DOMRect => ({
  left,
  top,
  width,
  height,
  x: left,
  y: top,
  right: left + width,
  bottom: top + height,
  toJSON: () => ({ left, top, width, height }),
});
function measure(t: Mounted) {
  const host = t.$('#terminal');
  Object.defineProperty(host, 'clientWidth', { configurable: true, value: 800 });
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 480 });
  t.$('#terminal-view').getBoundingClientRect = () => rect(0, 0, 810, 500);
  t.$('#terminal .xterm-screen').getBoundingClientRect = () => rect(10, 8, 800, 480);
}
const chipNodes = (t: Mounted) => all(t.host, '.attachment-chip');

for (const provider of ['claude', 'codex'] as const)
  test(`a ${provider} terminal gets a passive chip on known short references only; a click opens details and types nothing`, async () => {
    const t = await mountApp({
      sessions: [session('s1', { provider })],
      stored: { session: 's1' },
    });
    t.server.connections[0].onState(live(1, false));
    await flush();
    measure(t);
    const term = t.xterm.instances[0];
    const prompt = '❯ fix [Element:1] and [Element:7] [SS:1 tail [Element:1';
    term.show(textBuffer(['Mock CLI', prompt]));
    await wait(30);
    const chips = chipNodes(t);
    assert.equal(chips.length, 1, 'unknown, partial and fake references get no chip');
    const col = prompt.indexOf('[Element:1]');
    assert.equal(chips[0].dataset.selection, ID);
    assert.deepEqual(
      [chips[0].style.left, chips[0].style.top, chips[0].style.width, chips[0].style.height],
      [`${10 + col * 10}px`, '28px', '110px', '20px'],
      'the box covers exactly the 11 reference cells of row 2',
    );
    assert.equal(chips[0].textContent, '', 'no duplicate text over the native token');
    assert.equal(t.$('#attachment-chips').getAttribute('aria-hidden'), 'true');
    assert.equal(t.$('#terminal').contains(t.$('#attachment-chips')), false, 'outside xterm host');

    const links = linksAt(term, 2);
    assert.deepEqual(
      links.map((l) => l.text),
      ['[Element:1]'],
      'only the known reference is a link',
    );
    activate(links[0]);
    await flush();
    await flush();
    assert.equal(
      dialogOf(t.$('#selection-dialog')).open,
      true,
      'details open via the existing dialog',
    );
    assert.match(t.$('#selection-title').textContent, /button · Save/);
    assert.deepEqual(t.server.connections[0].inputs, [], 'nothing typed, nothing submitted');

    // The user backspaces into the token: the text is the CLI's, the chip simply goes away.
    term.show(textBuffer(['Mock CLI', '❯ fix [Element:']));
    await wait(30);
    assert.equal(chipNodes(t).length, 0);
    t.app.unmount();
  });

test('chips follow the alternate buffer, a legacy UUID reference, session switches and unmount', async () => {
  const t = await mountApp({
    sessions: [session('s1'), session('s2', { provider: 'codex' })],
    stored: { session: 's1' },
  });
  t.server.connections[0].onState(live(1, false));
  await flush();
  measure(t);
  const term = t.xterm.instances[0];
  term.show(
    textBuffer(['full-screen TUI', `  see piko://selection/${ID} here`], { type: 'alternate' }),
  );
  await wait(30);
  assert.equal(chipNodes(t).length, 1, 'legacy references of known selections get a chip too');
  assert.equal(chipNodes(t)[0].style.width, `${(17 + 36) * 10}px`);

  t.piko.session.openSession('s2');
  await wait(30);
  assert.equal(chipNodes(t).length, 0, 'the other session does not know s1’s selections yet');
  assert.equal(t.xterm.instances.length, 1, 'the same terminal instance');

  t.app.unmount();
  assert.equal(term.renders.size, 0, 'render subscription released');
  assert.equal(t.piko.session.chips.value.length, 0);
});

test('the notice never takes focus; its ✕ closes it and hands focus back to the terminal', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const screen = t.$('#terminal .xterm-screen');
  screen.focus();
  t.piko.feedback.flash('Saved.');
  await nextTick();
  assert.equal(t.$('#flash').hidden, false);
  assert.match(t.$('#flash-text').textContent, /Saved\./);
  assert.equal(document.activeElement, screen, 'appearing never steals terminal focus');
  const close = t.$('#flash-dismiss');
  assert.equal(close.getAttribute('aria-label'), 'Dismiss notice');
  assert.equal(close.getAttribute('title'), 'Dismiss');
  close.focus();
  close.click();
  await nextTick();
  assert.equal(t.$('#flash').hidden, true);
  assert.equal(document.activeElement, screen, 'focus returns to the shown terminal');
  assert.deepEqual(t.server.connections[0].inputs, [], 'closing types nothing');
  t.app.unmount();
});

test('a notice closed from its ✕ under Settings never focuses the obscured terminal; closing Settings still does', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const screen = t.$('#terminal .xterm-screen');
  t.$('#settings-button').click();
  await flush();
  assert.equal(t.$('#settings').hidden, false);
  t.piko.feedback.flash('Saved.');
  await nextTick();
  const close = t.$('#flash-dismiss');
  close.focus();
  close.click();
  await nextTick();
  assert.equal(t.$('#flash').hidden, true);
  assert.notEqual(document.activeElement, screen, 'the terminal behind Settings is not focused');
  assert.equal(t.$('#terminal').contains(document.activeElement), false);
  // The same with expiry: no terminal focus while Settings covers it.
  t.piko.feedback.flash('Again.');
  await nextTick();
  t.$('#flash-dismiss').focus();
  t.piko.feedback.dismissNotice();
  await nextTick();
  assert.equal(t.$('#terminal').contains(document.activeElement), false);
  key('Escape');
  await flush();
  assert.equal(t.$('#settings').hidden, true);
  assert.equal(document.activeElement, screen, 'closing Settings still returns to the terminal');
  t.app.unmount();
});

test('a reconnect status floats passively over the terminal; exited keeps its in-flow actions', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  const connection = t.server.connections[0];
  connection.onState(live(1, false));
  await nextTick();
  for (const status of ['disconnected', 'connecting', 'replaying'] as const) {
    connection.onState({ status });
    await nextTick();
    assert.equal(t.$('#term-status').hidden, false, status);
    assert.ok(t.$('#term-status').classList.contains('is-passive'), status + ' is passive');
    assert.equal(t.find('#term-status button'), null, status + ' has nothing to click');
  }
  connection.onState({ status: 'exited', exitCode: 0 });
  await nextTick();
  assert.equal(t.$('#term-status').classList.contains('is-passive'), false);
  assert.ok(t.$('#term-status button'), 'exited keeps resume/new/home');
  t.app.unmount();
});

test('the source badge follows the selected local project in home and terminal and opens its Source Link settings', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { project: 'p1' } });
  await flush();
  let badge = t.$('#source-badge');
  assert.equal(t.$('#home').hidden, false, 'home view');
  assert.equal(badge.dataset.state, 'not-linked');
  assert.equal(badge.tagName, 'BUTTON', 'a real button: Enter and Space activate it');
  assert.match(
    must(badge.getAttribute('aria-label')),
    /source not linked for site\. Open Source Link/,
  );
  assert.match(badge.title, /Source not linked.*Source Link settings/);
  assert.equal(element(badge, '.pixel-icon').dataset.icon, 'unlink');
  assert.deepEqual(
    t.server.calls.filter(([name, , action]) => name === 'source' && action === 'inspect'),
    [['source', 'p1', 'inspect']],
    'the selected project is checked once',
  );

  t.piko.session.selectProject('h1');
  await nextTick();
  assert.equal(t.find('#source-badge'), null, 'no badge for an imported HTML copy');
  t.piko.session.selectProject('p1');
  t.piko.session.openSession('s1');
  await flush();
  const connection = t.server.connections[0];
  connection.onState(live(1, false));
  await nextTick();
  badge = t.$('#source-badge');
  assert.equal(t.$('#terminal-view').hidden, false, 'terminal view');
  assert.equal(badge.dataset.state, 'not-linked', 'still shown over the terminal');

  badge.focus();
  badge.click();
  await flush();
  await flush();
  assert.equal(t.$('#settings').hidden, false);
  assert.equal(t.$('#tab-projects').getAttribute('aria-selected'), 'true');
  const card = t.$('[data-key="p:p1"]');
  assert.equal(card.getAttribute('aria-expanded'), 'true', 'the selected project is expanded');
  const area = t.$('[data-source="p1"]');
  const focused = document.activeElement;
  assert.ok(
    focused === area,
    `focus lands on its Source Link area, not ${focused?.tagName}#${focused?.id}[${focused?.getAttribute('data-source') || focused?.className || ''}]`,
  );
  assert.ok(area.querySelector('[data-key="refresh:p1"]'), 'whose controls follow in tab order');
  assert.equal(t.piko.session.state.sessionId, 's1', 'the shown terminal is kept');
  assert.equal(t.piko.workspace.state.projectId, 'p1', 'the selection is kept');
  assert.equal(connection.disposed, 0, 'the terminal socket stays open');
  assert.deepEqual(connection.inputs, [], 'nothing typed into the CLI');

  t.piko.overlays.close();
  await flush();
  t.$('#source-badge').click();
  await flush();
  await flush();
  assert.equal(
    t.$('[data-key="p:p1"]').getAttribute('aria-expanded'),
    'true',
    'a second click never toggles the card closed',
  );
  key('Escape');
  await flush();
  assert.equal(t.$('#settings').hidden, true);
  const back = document.activeElement;
  assert.ok(
    back === t.$('#terminal .xterm-screen'),
    `back to the terminal, not ${back?.tagName}#${back?.id}.${back?.className || ''}`,
  );
  t.app.unmount();
});

// ── Conversations and New chat ──
const CODEX_MISSING: ApiProvider = {
  id: 'codex',
  name: 'Codex',
  path: '',
  version: '',
  available: false,
  error: 'codex CLI not found. Install it and sign in in Terminal first.',
};
const CODEX: ApiProvider = { id: 'codex', name: 'Codex', path: '', version: '', available: true };
// Saved conversations c0 (newest) … c<n-1>; every third one is Codex.
const saved = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    session('c' + i, {
      provider: i % 3 === 2 ? 'codex' : 'claude',
      status: 'exited',
      canResume: true,
      createdAt: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
    }),
  );
// Lets the drawer's leave transition finish (no CSS durations in tests, so it ends at once).
async function waitForDrawerClose(host: HTMLElement) {
  const deadline = Date.now() + 5000;
  while (host.querySelector('#sessions')) {
    assert.ok(Date.now() < deadline, 'the conversations drawer did not finish closing');
    await wait(10);
  }
  await flush();
}
const launches = (t: Mounted) =>
  t.server.calls.filter(([name]) =>
    ['createSession', 'resumeSession', 'closeSession', 'interrupt'].includes(name),
  );
const menuItems = (t: Mounted) => all(t.host, '#new-chat-menu .menu-item');

test('New chat asks for the provider every time and always starts a new session, even for the shown provider', async () => {
  const t = await mountApp({
    sessions: [session('s1')],
    stored: { session: 's1' },
    providers: [CLAUDE, CODEX_MISSING],
  });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  assert.equal(t.find('#engine-button, #history-button'), null, 'no engine picker, no History');
  const button = t.$('#new-chat-button');
  assert.equal(button.getAttribute('aria-label'), 'New chat');
  assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  button.click();
  await flush();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.match(t.$('#new-chat-menu').textContent, /current terminal keeps running/);
  let [claude, codex] = menuItems(t);
  assert.deepEqual(
    menuItems(t).map((n) => element(n, '.menu-label').textContent),
    ['Claude Code', 'Codex'],
  );
  assert.equal(document.activeElement, claude, 'the menu takes focus');
  assert.equal(codex.getAttribute('aria-disabled'), 'true');
  assert.match(codex.title, /codex CLI not found/, 'an unavailable CLI says why');
  codex.click();
  await flush();
  assert.deepEqual(launches(t), [], 'an unavailable CLI sends no request');

  // Same provider as the shown terminal: still a new session, never a resume or reuse.
  claude.click();
  claude.click();
  await flush();
  assert.deepEqual(launches(t), [['createSession', 'claude', 'p1']], 'one launch, explicit');
  button.click();
  await flush();
  [claude] = menuItems(t);
  assert.equal(claude.getAttribute('aria-disabled'), 'true', 'busy while starting');
  assert.equal(element(claude, '.menu-hint').textContent, 'starting…');
  claude.click();
  key('Escape');
  await flush();
  assert.equal(document.activeElement, button, 'Escape returns focus to New chat');
  must(t.server.pending.createSession)(session('s3'));
  await flush();
  await flush();
  assert.equal(t.piko.session.state.sessionId, 's3', 'the new session is shown');
  assert.deepEqual(launches(t), [['createSession', 'claude', 'p1']]);
  assert.equal(must(t.server.connections.at(-1)).id, 's3');
  assert.equal(t.server.connections[0].disposed, 1, 's1 is detached, not closed');
  assert.equal(t.xterm.instances.length, 1, 'the one terminal is reused');
  t.app.unmount();
});

test('without a project, New chat and ⌥N explain it and launch nothing; home offers each provider', async () => {
  const t = await mountApp({ providers: [CLAUDE, CODEX] });
  key('n', { code: 'KeyN', altKey: true });
  await flush();
  await flush();
  const menu = t.$('#new-chat-menu');
  assert.equal(menu.hidden, false, '⌥N opens the provider menu');
  assert.match(menu.textContent, /Select a folder to start a chat/);
  const providers = menuItems(t).filter((n) => n.title !== '');
  assert.equal(document.activeElement, menuItems(t)[0], 'focus on “Choose project…”');
  for (const item of providers.slice(-2)) {
    assert.equal(item.getAttribute('aria-disabled'), 'true');
    assert.equal(element(item, '.menu-hint').textContent, 'folder required');
    item.click();
  }
  await flush();
  assert.deepEqual(launches(t), []);
  menuItems(t)[0].click();
  await flush();
  assert.equal(t.$('#project-menu').hidden, true);
  assert.equal(t.server.calls.filter(([name]) => name === 'pickProject').length, 1);
  await flush();

  const choices = all(t.host, '#choices .choice').map((n) => n.textContent);
  assert.match(choices[0], /Start Claude Code in site/);
  assert.match(choices[1], /Start Codex in site/);
  all(t.host, '#choices .choice')[1].click();
  await flush();
  assert.deepEqual(launches(t), [['createSession', 'codex', 'p1']], 'home names its provider');
  t.app.unmount();
});

test('Conversations: 10 rows per page; search, filters and refreshes reset or clamp the page; opening starts nothing', async () => {
  const t = await mountApp({
    sessions: saved(23),
    stored: { project: 'p1' },
    providers: [CLAUDE, CODEX],
  });
  const trigger = t.$('#conversations-button');
  assert.equal(trigger.getAttribute('aria-label'), 'Conversations');
  assert.equal(trigger.querySelector('.count-badge'), null, 'the drawer shows the count');
  assert.equal(t.find('#sessions'), null, 'no hidden list is mounted while closed');
  trigger.focus();
  trigger.click();
  await flush();
  const drawer = t.$('#sessions');
  assert.equal(drawer.getAttribute('role'), 'dialog');
  assert.equal(drawer.getAttribute('aria-modal'), 'true');
  assert.equal(document.activeElement, t.$('#sessions-search'));
  assert.equal(t.$('.topbar').inert, true, 'the top bar behind is inert');
  assert.match(t.$('#sessions-count').textContent, /site · 23 conversations/);
  const titles = () => all(t.host, '#sessions-list .row-title').map((n) => n.textContent);
  const range = () => t.$('#sessions-range').textContent;
  assert.deepEqual(
    titles(),
    saved(10).map((s) => s.title),
    'newest first, one page',
  );
  assert.equal(range(), '1–10 of 23');
  assert.equal(buttonOf(t.$('#sessions-prev')).disabled, true);
  t.$('#sessions-next').click();
  await nextTick();
  assert.deepEqual(
    titles(),
    saved(20)
      .slice(10)
      .map((s) => s.title),
  );
  t.$('#sessions-next').click();
  await nextTick();
  assert.equal(range(), '21–23 of 23');
  assert.equal(buttonOf(t.$('#sessions-next')).disabled, true);

  // A refresh that shrinks the list clamps the page instead of showing an empty one.
  const boot = must(t.piko.workspace.state.boot, 'the panel has no bootstrap yet');
  boot.sessions = boot.sessions.slice(0, 12);
  await nextTick();
  assert.equal(range(), '11–12 of 12');
  const search = fieldOf(t.$('#sessions-search'));
  search.value = 'chat c1';
  search.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(range(), '1–3 of 3', 'a query resets to page 1 (c1, c10, c11)');
  search.value = '';
  search.dispatchEvent(new Event('input'));
  await nextTick();
  t.$('#sessions-next').click();
  await nextTick();
  t.$('[data-filter="codex"]').click();
  await nextTick();
  assert.equal(range(), '1–4 of 4', 'a filter resets to page 1');
  assert.match(t.$('[data-filter="codex"]').textContent, /Codex\s*4/);
  assert.equal(
    t.host.querySelectorAll('#sessions-list .row').length,
    4,
    'only the shown page is in the DOM',
  );

  // Tab stays inside the drawer.
  const tab = (from: Element, shiftKey = false) =>
    from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }));
  t.$('#sessions-new').focus();
  tab(t.$('#sessions-new'), true);
  assert.equal(
    must(document.activeElement).closest('#sessions'),
    drawer,
    'Shift+Tab wraps inside',
  );
  tab(must(document.activeElement));
  assert.equal(document.activeElement, t.$('#sessions-new'), 'Tab wraps to the first control');

  key('Escape');
  await waitForDrawerClose(t.host);
  assert.equal(t.find('#sessions'), null, 'Escape closes');
  assert.equal(document.activeElement, trigger, 'focus returns to the Conversations button');
  trigger.click();
  await flush();
  assert.equal(range(), '1–10 of 23', 'reopening fetches the current server list and starts from page 1');
  t.$('.drawer-backdrop').click();
  await waitForDrawerClose(t.host);
  assert.equal(t.find('#sessions'), null, 'the backdrop closes');
  assert.deepEqual(launches(t), [], 'opening and closing start, resume and stop nothing');
  assert.equal(t.server.connections.length, 0);
  t.app.unmount();
});

test('the Conversations drawer asks for a project when none is selected', async () => {
  const t = await mountApp({ sessions: saved(3) });
  t.$('#conversations-button').click();
  await flush();
  assert.match(t.$('#sessions').textContent, /Choose a project to see its conversations/);
  key('Escape');
  await waitForDrawerClose(t.host);
  t.app.unmount();
});

test('Conversations rows: saved resumes that exact conversation, live attaches, legacy does nothing', async () => {
  const t = await mountApp({
    sessions: [
      session('s1'),
      session('s2'),
      session('saved', { status: 'exited' }),
      session('old', {
        status: 'exited',
        canResume: false,
        resumeUnavailableReason: 'Started before Piko saved conversation links.',
      }),
    ],
    stored: { session: 's1' },
  });
  t.server.connections[0].onState(live(1, false));
  await nextTick();
  const open = async () => {
    t.$('#conversations-button').click();
    await flush();
  };
  const row = (title: string) =>
    must(
      all(t.host, '#sessions-list .row').find((n) => n.textContent.includes(title)),
      'no conversation row for ' + title,
    );
  await open();
  const current = t.$('#sessions-list .row.is-current');
  assert.equal(current.getAttribute('aria-current'), 'true');
  assert.match(current.textContent, /chat s1.*terminal open · current/);
  const legacy = row('chat old');
  assert.equal(legacy.tagName, 'DIV');
  assert.match(legacy.textContent, /can’t resume · Started before Piko saved conversation links/);
  legacy.click();
  await flush();
  assert.deepEqual(launches(t), [], 'a legacy row starts nothing');

  row('chat s2').click();
  await waitForDrawerClose(t.host);
  assert.equal(t.find('#sessions'), null, 'opening a row closes the drawer');
  assert.equal(t.piko.session.state.sessionId, 's2');
  assert.equal(must(t.server.connections.at(-1)).id, 's2', 'a live row attaches to its terminal');
  assert.deepEqual(launches(t), [], 'nothing launched for a live row');

  await open();
  row('chat saved').click();
  await flush();
  assert.deepEqual(launches(t), [['resumeSession', 'saved']], 'exact resume of that id');
  must(t.server.pending.resumeSession)(session('saved'));
  await flush();
  await flush();
  assert.equal(t.piko.session.state.sessionId, 'saved');
  assert.equal(t.xterm.instances.length, 1, 'one terminal for every switch');
  t.app.unmount();
});

test('New chat from the drawer or ⌥N closes the drawer first, then opens the top bar menu', async () => {
  const t = await mountApp({ sessions: saved(3), stored: { project: 'p1' } });
  for (const open of [
    () => t.$('#sessions-new').click(),
    () => key('n', { code: 'KeyN', altKey: true }),
  ]) {
    t.$('#conversations-button').click();
    await flush();
    open();
    await waitForDrawerClose(t.host);
    assert.equal(t.find('#sessions'), null, 'the drawer closed');
    assert.equal(t.$('.topbar').inert, false, 'the top bar is interactive again');
    assert.equal(t.$('#new-chat-menu').hidden, false, 'the provider menu is open');
    assert.ok(t.$('#new-chat-menu').contains(document.activeElement), 'focus is in the menu');
    key('Escape');
    await flush();
  }
  assert.deepEqual(launches(t), []);
  t.app.unmount();
});

test('Jump to latest shows only while scrolled up in the normal buffer and calls xterm’s scrollToBottom', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const term = t.xterm.instances[0];
  term.show(textBuffer(['a', 'b'], { baseY: 40, viewportY: 40 }));
  await wait(30);
  assert.equal(t.find('#jump-latest'), null, 'following the bottom: no jump');
  term.show(textBuffer(['a', 'b'], { baseY: 40, viewportY: 12 }));
  await wait(30);
  const jump = t.$('#jump-latest');
  assert.match(jump.textContent, /Jump to latest/);
  assert.equal(t.$('#terminal').contains(jump), false, 'outside the xterm host');
  jump.click();
  await wait(30);
  assert.equal(term.bottoms, 1);
  assert.equal(t.find('#jump-latest'), null);
  assert.equal(document.activeElement, t.$('#terminal .xterm-screen'), 'back to the CLI prompt');
  term.show(textBuffer(['full-screen TUI'], { type: 'alternate', baseY: 40, viewportY: 12 }));
  await wait(30);
  assert.equal(t.find('#jump-latest'), null, 'the alternate screen has no scrollback');
  assert.deepEqual(t.server.connections[0].inputs, [], 'nothing typed');
  assert.equal(t.xterm.instances.length, 1);
  t.app.unmount();
});

// No custom scroll control: the normal buffer keeps xterm's own scrollbar, a full-screen CLI gets
// the wheel straight from xterm, and the terminal view's DOM never changes with the buffer.
test('no scroll rail in any mode; the normal buffer keeps xterm’s bar and the view stays put', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  const connection = t.server.connections[0];
  connection.onState(live(1, false));
  await flush();
  const term = t.xterm.instances[0],
    view = t.$('#terminal-view'),
    wheels: Event[] = [];
  t.$('#terminal .xterm-screen').addEventListener('wheel', (event) => wheels.push(event));
  const layout = () => [...view.children].map((child) => child.id || child.className);
  const before = layout();
  const RAIL = '#scroll-rail, .scroll-rail, #scroll-up, #scroll-down, #scroll-grip, .scroll-track';
  term.show(textBuffer(['a', 'b'], { baseY: 40, viewportY: 40 }));
  await wait(30);
  assert.ok(view.classList.contains('has-scrollback'), 'xterm’s proportional bar stays visible');
  for (const mouse of ['none', 'x10', 'vt200', 'drag', 'any']) {
    term.modes = { mouseTrackingMode: mouse };
    term.show(textBuffer(['full-screen CLI'], { type: 'alternate' }));
    await wait(30);
    assert.equal(document.querySelector(RAIL), null, `${mouse}: no rail`);
    assert.equal(view.classList.contains('has-scrollback'), false, `${mouse}: no history bar`);
    assert.deepEqual(layout(), before, `${mouse}: no overlay added beside xterm`);
  }
  term.show(textBuffer(['back'], { baseY: 12, viewportY: 12 }));
  await wait(30);
  assert.ok(view.classList.contains('has-scrollback'), 'history scrolls natively again');
  assert.deepEqual(layout(), before);
  assert.equal(t.$('#terminal').children.length, 1, 'xterm’s DOM is untouched');
  assert.equal('scrollWheel' in t.piko.session, false, 'no wheel replay API');
  assert.equal('forwardWheel' in t.piko.session, false);
  assert.deepEqual(wheels, [], 'Piko never synthesizes wheel events');
  assert.deepEqual(connection.inputs, [], 'nothing typed');
  t.app.unmount();
  assert.equal(t.piko.session.hasScrollback.value, false, 'unmount clears the state');
});

test('another tab’s conversation: no capture, no instruction; a small notice explains and re-checks', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const screen = t.$('#terminal .xterm-screen');
  screen.focus();
  t.server.context.reply = {
    ready: false,
    state: 'other-tab',
    title: 'Checkout · Shop',
    message:
      'This conversation is linked to a different Chrome tab. Return to that tab and open Piko, or start a new conversation here.',
  };
  t.piko.feedback.flash('Older notice.');
  for (const action of ['pick', 'shot', 'region']) {
    t.$(`[data-browser="${action}"]`).click();
    await flush();
  }
  assert.ok(!t.server.calls.some(([name]) => name === 'browser'), 'nothing was asked of Chrome');
  assert.equal(t.piko.feedback.notice.value, '', 'no "Click an element" or stale notice');
  assert.equal(t.$('#flash').hidden, true);
  assert.equal(t.$('#error').hidden, true, 'not the error bar');
  const notice = t.$('#browser-notice');
  assert.equal(notice.hidden, false);
  assert.match(t.$('#browser-notice-text').textContent, /linked to a different Chrome tab/);
  assert.match(t.$('#browser-notice-tab').textContent, /linked tab\s+Checkout · Shop/);
  assert.equal(document.activeElement, screen, 'the notice never takes focus');
  const pick = t.$('[data-browser="pick"]');
  assert.match(
    must(pick.dataset.tipNote),
    /different Chrome tab/,
    'tools no longer promise to work here',
  );
  assert.equal(pick.getAttribute('aria-describedby'), 'browser-notice-text');
  assert.deepEqual(t.server.connections[0].inputs, [], 'nothing typed');

  // Still not ready: the same explanation stays; ready: it goes and the tools work again.
  t.$('#browser-recheck').click();
  await flush();
  assert.equal(notice.hidden, false);
  t.server.context.reply = { ready: true, state: 'ready' };
  t.$('#browser-recheck').focus();
  t.$('#browser-recheck').click();
  await flush();
  assert.equal(notice.hidden, true);
  assert.equal(document.activeElement, screen, 'focus goes back to the terminal');
  assert.match(t.$('#flash-text').textContent, /ready for this conversation/);
  assert.equal(pick.dataset.tipTitle, 'Pick element');
  assert.equal(pick.dataset.tipNote, undefined);
  assert.equal(pick.getAttribute('aria-describedby'), null);
  assert.ok(!t.server.calls.some(([name]) => name === 'browser'), 'checking never captures');
  t.app.unmount();
});

test('opened in another tab’s panel: the refused attach names the linked tab, tools stay off', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  const connection = t.server.connections[0];
  t.server.context.reply = {
    ready: false,
    state: 'other-tab',
    title: 'Checkout · Shop',
    message:
      'This conversation is linked to a different Chrome tab. Return to that tab and open Piko, or start a new conversation here.',
  };
  const refused =
    'This terminal belongs to another Chrome tab. Open it there or start a new terminal here.';
  connection.onError(Object.assign(new Error(refused), { code: 'other-tab' }));
  await flush();
  assert.equal(t.piko.session.isLive(), false, 'the attach guard stays in force');
  assert.match(t.$('#term-status').textContent, /belongs to another Chrome tab/);
  assert.doesNotMatch(t.$('#term-status').textContent, /resume/, 'resuming here is refused too');
  assert.match(t.$('#term-status').textContent, /new/);
  for (const action of ['pick', 'grid', 'shot', 'region']) {
    const tool = buttonOf(t.$(`[data-browser="${action}"]`));
    assert.equal(tool.disabled, true, action + ' stays disabled');
    assert.equal(tool.dataset.tipNote, refused);
  }
  assert.equal(t.$('#browser-notice').hidden, false, 'the linked tab is explained on opening');
  assert.match(t.$('#browser-notice-text').textContent, /linked to a different Chrome tab/);
  assert.match(t.$('#browser-notice-tab').textContent, /linked tab\s+Checkout · Shop/);
  assert.equal(buttonOf(t.$('#browser-recheck')).disabled, false);
  assert.deepEqual(
    t.server.calls.filter(([name]) => name === 'browserContext'),
    [['browserContext', 's1']],
  );
  t.$('#browser-recheck').click();
  await flush();
  assert.equal(t.$('#browser-notice').hidden, false, 'still another tab after checking again');
  assert.equal(t.server.connections.length, 1, 'no reattach, reload or rebind');
  assert.equal(connection.disposed, 0);
  assert.ok(!t.server.calls.some(([name]) => name === 'browser'), 'nothing was asked of Chrome');
  assert.deepEqual(connection.inputs, [], 'nothing typed');

  // Any other attach error stays the plain terminal error, with no browser lookup.
  t.piko.session.dismissBrowserIssue();
  const before = t.server.calls.length;
  connection.onError(new Error('Terminal is no longer running.'));
  await flush();
  assert.equal(t.server.calls.length, before);
  assert.equal(t.$('#browser-notice').hidden, true);
  assert.equal(t.$('[data-browser="pick"]').dataset.tipNote, 'Terminal is not live');
  t.app.unmount();
});

test('the browser notice belongs to its conversation and can be dismissed', async () => {
  const t = await mountApp({
    sessions: [session('s1'), session('s2')],
    stored: { session: 's1' },
  });
  t.server.connections[0].onState(live(1, false));
  await flush();
  t.server.context.reply = { ready: false, state: 'unsupported', message: 'Cannot inspect.' };
  t.$('[data-browser="shot"]').click();
  await flush();
  assert.equal(t.$('#browser-notice').hidden, false);
  assert.equal(t.find('#browser-notice-tab'), null, 'no tab title unless the server gave one');
  t.piko.session.openSession('s2');
  await flush();
  assert.equal(t.$('#browser-notice').hidden, true, 'another conversation starts clean');
  t.$('[data-browser="shot"]').click();
  await flush();
  t.$('#browser-notice-dismiss').click();
  await flush();
  assert.equal(t.$('#browser-notice').hidden, true);
  t.app.unmount();
});

test('a capture the server rejects clears its instruction and shows the server’s error', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const rejects: Array<(reason: Error) => void> = [];
  t.server.api.browser = (action, id) => {
    t.server.calls.push(['browser', action, id]);
    return new Promise<CaptureReply>((_, no) => {
      rejects.push(no);
    });
  };
  t.$('[data-browser="pick"]').click();
  await flush();
  assert.match(t.$('#flash-text').textContent, /Click an element on the page/);
  assert.equal(t.$('#flash .pixel-icon').dataset.icon, 'pick');
  must(rejects[0], 'the capture was never requested')(
    new Error('This terminal belongs to another Chrome tab.'),
  );
  await flush();
  assert.equal(t.$('#flash').hidden, true, 'the instruction is gone');
  assert.match(t.$('#error-text').textContent, /belongs to another Chrome tab/);
  assert.ok(!t.server.calls.some(([name]) => name === 'addSelection'), 'nothing inserted');
  assert.ok(!/added to the prompt/.test(t.piko.feedback.notice.value), 'no success notice');
  t.app.unmount();
});

test('pick, shot and region each insert their reference exactly once, never with Enter', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const inserted = () => t.server.calls.filter(([name]) => name === 'addSelection');
  for (const [n, action] of (['pick', 'shot', 'region'] as const).entries()) {
    const id = `00000000-0000-4000-8000-00000000001${n}`;
    const selection = captured({ id, label: action + ' capture', kind: action });
    t.$(`[data-browser="${action}"]`).click();
    await flush();
    const before = t.server.calls.filter(([name]) => name === 'browserContext').length;
    assert.ok(before >= n + 1, 'the tab was checked first');
    must(t.server.pending.browser)({ selection });
    // The server's selection event for the same capture must not insert it a second time.
    t.server.emit({ type: 'selection', sessionId: 's1', selection });
    await flush();
    assert.deepEqual(inserted().at(-1), ['addSelection', 's1', id]);
    assert.equal(inserted().length, n + 1, action + ' inserted once');
    assert.equal(t.$('#flash').dataset.tone, 'success');
    assert.match(t.$('#flash-text').textContent, /added to the prompt/);
  }
  assert.deepEqual(t.server.connections[0].inputs, [], 'the UI typed nothing, no Enter');
  t.app.unmount();
});

test('the selection dialog shows a large capture as a bounded tree with image and metadata', async () => {
  const t = await mountApp({ sessions: [session('s1')], stored: { session: 's1' } });
  t.server.connections[0].onState(live(1, false));
  await flush();
  const details = {
    url: 'https://example.test/page',
    element: { tag: 'div', text: '<b>' + 'w'.repeat(9000) + '</b>' },
    map: Array.from({ length: 2500 }, (_, i) => ({ i, tag: 'div' })),
  };
  t.piko.session.selection.value = {
    id: ID,
    label: 'div · map',
    kind: 'region',
    reference: '[Region:4]',
    createdAt: new Date().toISOString(),
    image: 'data:image/png;base64,AAAA',
    details,
  };
  await flush();
  const dialog = dialogOf(t.$('#selection-dialog'));
  assert.equal(dialog.open, true);
  assert.equal(t.$('#selection-title').textContent, 'div · map');
  assert.match(t.$('#selection-meta').textContent, /\[Region:4\]\s*region/);
  assert.equal(t.$('#selection-image').getAttribute('src'), 'data:image/png;base64,AAAA');
  assert.equal(t.$('#selection-image').hidden, false);
  const rows = all(dialog, '[role="treeitem"]');
  assert.ok(rows.length < 20, 'the 2500-item map starts closed: ' + rows.length);
  const map = must(
    rows.find((r) => r.querySelector('.json-key')?.textContent === 'map'),
    'no row for the map',
  );
  assert.match(map.textContent, /\[2500 items\]/);
  assert.equal(dialog.querySelector('b'), null, 'captured markup stays text');
  assert.ok(dialog.querySelector('.json-expand'), 'the long text offers explicit expansion');
  t.$('#selection-close').click();
  await flush();
  assert.equal(dialog.open, false);
  assert.equal(t.piko.session.selection.value, null);
  t.app.unmount();
});
test('Skills can create a YAML entry, retain an invalid draft, and reload the saved entry', async (ctx) => {
  const { Skills } = await import('../server/skills.ts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'piko-skill-form-'));
  ctx.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = new Skills(dir);
  const t = await mountApp();
  Object.assign(t.server.api, {
    skills: () => catalog.list(),
    saveSkill: ({ content }: {content: string}) => catalog.saveYaml(content),
  });
  t.piko.overlays.openSettings('skills');
  const until = async (condition: () => boolean) => {
    for (let n = 0; n < 100 && !condition(); n++) await wait(10);
    assert.ok(condition());
  };
  await until(() => !!t.host.querySelector('.skill-row'));
  const add = must(
    all(t.host, 'button').find((button) => button.textContent.includes('Add skill')),
    'no Add skill button',
  );
  add.click();
  await flush();
  const editor = t.$('#new-skill');
  const { EditorView } = await import('@codemirror/view');
  const view = EditorView.findFromDOM(editor);
  assert.ok(view);
  assert.equal(view.state.selection.main.head, view.state.doc.length, 'typing begins in instructions');
  const submit = (yaml: string) => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: yaml } });
    must(editor.closest('form'), 'the skill editor is not in a form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  };
  submit('id: incomplete');
  await until(() => !!t.find('.skill-form [role=alert]'));
  assert.equal(view.state.doc.toString(), 'id: incomplete');
  submit(`id: my-example
name: Example Skill
enabled: true
instructions: Check this folder.`);
  await until(() => !!t.find('[data-key="skill:my-example"]'));
  assert.equal(t.find('#new-skill'), null);
  assert.ok((await new Skills(dir).list()).some(skill => skill.id === 'my-example'));
});
