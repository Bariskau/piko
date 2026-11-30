import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

type Listener = (...args: unknown[]) => unknown;
function event() {
  const listeners: Listener[] = [];
  return {
    addListener: (fn: Listener) => listeners.push(fn),
    fire: (...args: unknown[]) => listeners.map((fn) => fn(...args)),
  };
}
// Shapes of the Chrome API arguments the background script passes to the fakes below.
interface TitleDetails {
  tabId?: number;
  title: string;
}
interface BadgeDetails {
  tabId?: number;
  text: string;
}
interface PanelOptions {
  tabId?: number;
  path?: string;
  enabled?: boolean;
}
interface OpenOptions {
  tabId?: number;
}
interface NativeReply {
  origin?: string;
  token?: string;
  error?: string;
}
type TitleCall = ['title', TitleDetails];
type BadgeCall = ['badge', BadgeDetails];
type OptionsCall = ['options', PanelOptions];
type Call =
  | TitleCall
  | BadgeCall
  | OptionsCall
  | ['badgeColor', unknown]
  | ['open', OpenOptions]
  | ['navigate', number, { url: string }]
  | ['reload', number]
  | ['attach']
  | ['detach'];
function lastBadge(calls: Call[]): BadgeCall {
  const found = calls.findLast((c): c is BadgeCall => c[0] === 'badge');
  if (!found) throw new Error('No badge was set');
  return found;
}
function lastTitle(calls: Call[]): TitleCall {
  const found = calls.findLast((c): c is TitleCall => c[0] === 'title');
  if (!found) throw new Error('No action title was set');
  return found;
}
async function fixture() {
  const calls: Call[] = [],
    tab = { id: 7, title: 'Fixture', url: 'https://example.test/app' };
  const chrome = {
    storage: { session: { get: async () => ({}), set: async () => {} } },
    action: {
      onClicked: event(),
      setTitle: async (o: TitleDetails): Promise<unknown> => calls.push(['title', o]),
      setBadgeText: async (o: BadgeDetails): Promise<unknown> => calls.push(['badge', o]),
      setBadgeBackgroundColor: async (o: unknown): Promise<unknown> =>
        calls.push(['badgeColor', o]),
    },
    sidePanel: {
      setOptions: async (o: PanelOptions): Promise<unknown> => calls.push(['options', o]),
      open: async (o: OpenOptions): Promise<unknown> => calls.push(['open', o]),
    },
    runtime: {
      id: 'a'.repeat(32),
      getURL: (p: string) => 'chrome-extension://' + 'a'.repeat(32) + '/' + p,
      onMessage: event(),
      onConnect: event(),
      sendNativeMessage: async (): Promise<NativeReply> => ({}),
    },
    tabs: {
      get: async () => tab,
      update: async (id: number, o: { url: string }) => {
        calls.push(['navigate', id, o]);
        tab.url = o.url;
      },
      reload: async (id: number) => calls.push(['reload', id]),
      sendMessage: async () => ({}),
      onRemoved: event(),
      onUpdated: event(),
    },
    scripting: { executeScript: async () => [] },
    debugger: {
      attach: async () => calls.push(['attach']),
      detach: async () => calls.push(['detach']),
      sendCommand: async (_: unknown, method: string) =>
        method === 'Page.captureScreenshot' ? { data: 'fixture' } : { result: { value: 42 } },
    },
  };
  const context = vm.createContext({
    chrome,
    URL,
    WebSocket: { OPEN: 1 },
    console,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
  });
  vm.runInContext(
    await readFile(new URL('../build/extension/background.js', import.meta.url), 'utf8'),
    context,
  );
  await vm.runInContext('register(7)', context);
  return { chrome, calls, tab, context };
}
test('reload and debugger actions do not disable or close the side panel', async () => {
  const { context, calls, chrome, tab } = await fixture();
  await vm.runInContext('browserCall(7,"refresh")', context);
  await vm.runInContext('browserCall(7,"shot")', context);
  chrome.tabs.onUpdated.fire(7, { status: 'complete' }, tab);
  assert.ok(calls.some((c) => c[0] === 'reload'));
  assert.ok(calls.some((c) => c[0] === 'detach'));
  assert.ok(!calls.some((c) => c[0] === 'options'));
});
test('new origin needs explicit rebind; requested local preview can replace bound blank tab', async () => {
  const { context, tab } = await fixture();
  tab.url = 'https://another.test/account';
  await assert.rejects(() => vm.runInContext('browserCall(7,"grid")', context), /different site/);
  await vm.runInContext(
    'browserCall(7,"open_preview",{url:"http://127.0.0.1:1234/index.html"})',
    context,
  );
  assert.equal(tab.url, 'http://127.0.0.1:1234/index.html');
  await assert.rejects(
    () => vm.runInContext('browserCall(7,"open_preview",{url:"https://evil.test"})', context),
    /Invalid local/,
  );
});
test('blank tab can open terminal but cannot pretend browser inspection is available', async () => {
  const { context, tab, chrome, calls } = await fixture();
  tab.url = 'chrome://newtab/';
  await vm.runInContext('register(7)', context);
  await assert.rejects(
    () => vm.runInContext('browserCall(7,"grid")', context),
    /inspection is unavailable/,
  );
  chrome.action.onClicked.fire(tab);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c[0] === 'options' && c[1].tabId === 7 && c[1].enabled));
  assert.ok(
    calls.some((c) => c[0] === 'open' && c[1].tabId === 7),
    'blank tab still opens the panel',
  );
});

// Chrome grants sidePanel.open a user gesture only while the action click listener runs synchronously.
interface GestureState {
  gesture: boolean;
  opens: (OpenOptions & { gesture: boolean; optionsPending: boolean })[];
  options: (PanelOptions & { gesture: boolean })[];
  resolveOptions: ((value?: unknown) => void) | null;
  unhandled: unknown[];
  click: (tab: unknown) => void;
}
function gestureStubs(chrome: Awaited<ReturnType<typeof fixture>>['chrome']) {
  const state: GestureState = {
    gesture: false,
    opens: [],
    options: [],
    resolveOptions: null,
    unhandled: [],
    click: (tab) => {
      state.gesture = true;
      try {
        chrome.action.onClicked.fire(tab);
      } finally {
        state.gesture = false;
      }
    },
  };
  chrome.sidePanel.setOptions = (o) => {
    state.options.push({ ...o, gesture: state.gesture });
    return new Promise((resolve) => {
      state.resolveOptions = resolve;
    });
  };
  chrome.sidePanel.open = (o) => {
    state.opens.push({ ...o, gesture: state.gesture, optionsPending: !!state.resolveOptions });
    return state.gesture
      ? Promise.resolve()
      : Promise.reject(
          new Error('sidePanel.open() may only be called in response to a user gesture.'),
        );
  };
  return state;
}
const ticks = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

test('action click opens the side panel inside the user gesture, before setOptions resolves', async () => {
  const { chrome, tab } = await fixture();
  const g = gestureStubs(chrome);
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    g.click(tab);
    assert.equal(g.options.length, 1);
    assert.deepEqual(
      { ...g.options[0] },
      { tabId: 7, path: 'panel.html?tabId=7', enabled: true, gesture: true },
      'per-tab path set in the gesture',
    );
    assert.equal(g.opens.length, 1, 'open dispatched synchronously in the click listener');
    assert.deepEqual(
      { ...g.opens[0] },
      { tabId: 7, gesture: true, optionsPending: true },
      'open called with the same tab while the gesture is active and options are still pending',
    );
    if (!g.resolveOptions) throw new Error('setOptions was never called');
    g.resolveOptions();
    await ticks();
    assert.equal(g.opens.length, 1, 'no second open after setOptions resolves');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('open and setOptions rejections are handled, reported on the action, and never retried', async () => {
  const { chrome, tab, calls, context } = await fixture();
  const scheduled: number[] = [];
  context.setTimeout = (fn: () => unknown, ms: number) => {
    scheduled.push(ms);
    return scheduled.length;
  };
  chrome.sidePanel.setOptions = () => Promise.reject(new Error('options failed'));
  let opens = 0;
  chrome.sidePanel.open = () => {
    opens++;
    return Promise.reject(
      new Error('sidePanel.open() may only be called in response to a user gesture.'),
    );
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    chrome.action.onClicked.fire(tab);
    await ticks(10);
    assert.deepEqual(unhandled, [], 'no uncaught promise');
    assert.equal(opens, 1, 'no automatic retry once the gesture is gone');
    assert.deepEqual(scheduled, [], 'nothing scheduled to reopen');
    const badge = lastBadge(calls),
      title = lastTitle(calls);
    assert.equal(badge[1].tabId, 7);
    assert.equal(badge[1].text, '!');
    assert.equal(title[1].tabId, 7);
    assert.match(title[1].title, /click the Piko icon again/i);
    assert.doesNotMatch(title[1].title, /token|[0-9a-f]{32}/i, 'no secrets in diagnostics');

    chrome.sidePanel.setOptions = async () => {};
    chrome.sidePanel.open = async () => {};
    chrome.action.onClicked.fire(tab);
    await ticks(10);
    assert.equal(lastBadge(calls)[1].text, '', 'badge cleared after a successful open');
    assert.doesNotMatch(lastTitle(calls)[1].title, /again/, 'tooltip restored');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('throwing Chrome APIs and failing badge reporting stay contained', async () => {
  const { chrome, tab } = await fixture();
  chrome.sidePanel.setOptions = () => {
    throw new Error('sync options failure');
  };
  chrome.sidePanel.open = () => {
    throw new Error('sync open failure');
  };
  chrome.action.setBadgeText = () => Promise.reject(new Error('badge failed'));
  chrome.action.setTitle = () => {
    throw new Error('title failed');
  };
  chrome.action.setBadgeBackgroundColor = () => Promise.reject(new Error('color failed'));
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.doesNotThrow(() => chrome.action.onClicked.fire(tab));
    await ticks(10);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('missing or invalid tab ids never open or configure a panel', async () => {
  const { chrome, calls, context } = await fixture();
  const before = calls.length;
  for (const tab of [undefined, {}, { id: -1 }, { id: '7' }, { id: 1.5 }, { id: NaN }])
    assert.doesNotThrow(() => chrome.action.onClicked.fire(tab));
  await ticks();
  assert.deepEqual(
    calls.slice(before).filter((c) => ['options', 'open'].includes(c[0])),
    [],
  );
  assert.equal(vm.runInContext('allowed.size', context), 1, 'no other tab registered');
});

test('the panel is configured only for the clicked tab, never globally', async () => {
  const { chrome, calls, tab } = await fixture();
  chrome.action.onClicked.fire({ ...tab, id: 12 });
  await ticks();
  const options = calls.filter((c): c is OptionsCall => c[0] === 'options').map((c) => c[1]);
  assert.deepEqual(
    options.map((o) => ({ ...o })),
    [{ tabId: 12, path: 'panel.html?tabId=12', enabled: true }],
  );
  assert.ok(
    options.every((o) => Number.isInteger(o.tabId)),
    'no default/global panel path',
  );
});

test('Piko keeps its stable extension identity for the bundled native host', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'),
  );
  const hash = createHash('sha256')
    .update(Buffer.from(manifest.key, 'base64'))
    .digest('hex')
    .slice(0, 32);
  const id = [...hash].map((n) => String.fromCharCode(97 + parseInt(n, 16))).join('');
  assert.equal(id, 'olpecnmbnegmdboolfnkbmbkkniemgho');
  assert.equal(manifest.name, 'Piko');
});

test('service connection ports accept only this extension panel', async () => {
  const { chrome, context } = await fixture();
  vm.runInContext('connect=async()=>({})', context);
  const port = (url: string, id = chrome.runtime.id) => ({
    name: 'piko-panel',
    sender: { url, id },
    postMessage: () => {},
    onDisconnect: event(),
  });
  const accepted = port(chrome.runtime.getURL('panel.html') + '?tabId=7');
  chrome.runtime.onConnect.fire(port('https://example.test/panel.html'));
  chrome.runtime.onConnect.fire(port('file:///panel.html?tabId=7'));
  chrome.runtime.onConnect.fire(
    port('chrome-extension://' + 'b'.repeat(32) + '/panel.html?tabId=7'),
  );
  chrome.runtime.onConnect.fire(port(chrome.runtime.getURL('other.html')));
  chrome.runtime.onConnect.fire(port(chrome.runtime.getURL('panel.html'), 'b'.repeat(32)));
  assert.equal(vm.runInContext('panels.size', context), 0);
  chrome.runtime.onConnect.fire(accepted);
  assert.equal(vm.runInContext('panels.size', context), 1);
  accepted.onDisconnect.fire();
  assert.equal(vm.runInContext('panels.size', context), 0);
});

test('reconnecting service sends changed connection to open panels and retries after an intentional stop', async () => {
  const { chrome, context } = await fixture();
  const sockets: Socket[] = [],
    scheduled = new Map<number, { fn: () => unknown; ms: number }>(),
    messages: NativeReply[] = [];
  const lastScheduled = () => {
    const timer = [...scheduled.values()].at(-1);
    if (!timer) throw new Error('No reconnect was scheduled');
    return timer;
  };
  const lastMessage = () => {
    const message = messages.at(-1);
    if (!message) throw new Error('No message reached the panel');
    return message;
  };
  let serial = 0,
    nativeCalls = 0;
  context.setTimeout = (fn: () => unknown, ms: number) => {
    const id = ++serial;
    scheduled.set(id, { fn, ms });
    return id;
  };
  context.clearTimeout = (id: number) => scheduled.delete(id);
  class Socket {
    static OPEN = 1;
    readyState = 0;
    // Assigned by the background script; declared only, so no own property exists until then.
    declare onopen?: () => void;
    declare onclose?: () => void;
    listeners: Record<string, (() => void) | undefined> = {};
    constructor() {
      sockets.push(this);
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.listeners.open?.();
      });
    }
    addEventListener(name: string, fn: () => void) {
      this.listeners[name] = fn;
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  context.WebSocket = Socket;
  let reply: NativeReply = { origin: 'http://127.0.0.1:1234', token: 'a'.repeat(64) };
  chrome.runtime.sendNativeMessage = async () => {
    nativeCalls++;
    return reply;
  };
  const port = {
    name: 'piko-panel',
    sender: { id: chrome.runtime.id, url: chrome.runtime.getURL('panel.html') + '?tabId=7' },
    postMessage: (m: NativeReply) => messages.push(m),
    onDisconnect: event(),
  };
  chrome.runtime.onConnect.fire(port);
  await new Promise((r) => setImmediate(r));
  await vm.runInContext('connect()', context);
  assert.equal(sockets.length, 1);
  assert.equal(nativeCalls, 1);
  assert.equal(lastMessage().origin, 'http://127.0.0.1:1234');
  reply = { error: 'Piko was stopped from the menu bar.' };
  sockets[0].close();
  const first = lastScheduled();
  await first.fn();
  assert.match(lastMessage().error ?? '', /stopped/);
  assert.ok(lastScheduled().ms <= 10000);
  reply = { origin: 'http://127.0.0.1:4321', token: 'b'.repeat(64) };
  await lastScheduled().fn();
  assert.equal(sockets.length, 2);
  assert.equal(lastMessage().origin, reply.origin);
  assert.equal(lastMessage().token, reply.token);
});

test('a cancelled picker releases the tab and late events cannot settle its replacement', async () => {
  const { context, chrome, tab } = await fixture();
  for (const action of ['pick', 'region']) {
    const first = vm.runInContext(`browserCall(7, "${action}", { token: "first" })`, context);
    await vm.runInContext('browserCall(7, "cancel-pick", { token: "first" })', context);
    assert.equal((await first).cancelled, true);
    const next = vm.runInContext(`browserCall(7, "${action}", { token: "second" })`, context);
    const sender = { id: chrome.runtime.id, tab };
    chrome.runtime.onMessage.fire({ type: 'piko:pick-cancelled', token: 'first' }, sender);
    assert.equal(vm.runInContext('pendingPicks.get(7)?.token', context), 'second');
    chrome.runtime.onMessage.fire({ type: 'piko:pick-cancelled', token: 'second' }, sender);
    assert.equal((await next).cancelled, true);
  }
});
