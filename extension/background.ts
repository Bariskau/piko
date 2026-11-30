import { z } from 'zod';
import { recordBug } from './bug-recorder.ts';
import { captureFrames } from './capture-frames.ts';
import { NATIVE_HOST, type ServiceConnection, type PanelPortMessage } from './messages.ts';
import { validConnection, errorText } from './panel/connection.ts';
const tabShape = z.object({
  id: z.number().int(),
  title: z.string(),
  url: z.string(),
  boundOrigin: z.string().nullable(),
  pageVersion: z.number().int().optional(),
});
const callShape = z.object({
  type: z.literal('call'),
  id: z.string(),
  tabId: z.number().int(),
  name: z.string(),
  args: z.record(z.string(), z.unknown()).optional(),
});
type Params = Record<string, unknown>;
type Send = (method: string, params?: Params) => Promise<unknown>;
import { readComponent } from './components.js';
let connection: ServiceConnection | null = null,
  ws: WebSocket | null = null,
  reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const allowed = new Map<number, z.output<typeof tabShape>>(),
  pendingPicks = new Map<
    number,
    { token: string; resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >(),
  debugLocks = new Set<number>();
// Older services send pick/region without the panel's token. Reserve one upcoming
// gesture per bound tab; cancellation never searches for an arbitrary open picker.
const legacyGestures = new Map<number,{token:string;action:'pick'|'region';cancelled:boolean;claimed:boolean;expires:ReturnType<typeof setTimeout>}>();
function releaseGesture(tabId:number,token?:string) {
  const g=legacyGestures.get(tabId);
  if(g && (token===undefined || token===g.token)) {
    clearTimeout(g.expires); legacyGestures.delete(tabId);
  }
}
let nativePromise: Promise<ServiceConnection> | null = null,
  connectionPromise: Promise<ServiceConnection> | null = null,
  reconnectDelay = 1500;
const panels = new Set<chrome.runtime.Port>();
function notifyPanels(message: PanelPortMessage) {
  for (const port of panels)
    try {
      port.postMessage(message);
    } catch {
      panels.delete(port);
    }
}
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(
    () =>
      connect().catch((error) => {
        notifyPanels({ type: 'service-status', error: error.message });
        scheduleReconnect();
      }),
    reconnectDelay,
  );
  reconnectDelay = Math.min(reconnectDelay * 2, 10000);
}
function nativeConnect() {
  if (nativePromise) return nativePromise;
  nativePromise = chrome.runtime
    .sendNativeMessage(NATIVE_HOST, { type: 'connect' })
    .then((raw: unknown) => {
      const failure = z.object({ error: z.string() }).safeParse(raw);
      if (failure.success) throw Error(failure.data.error);
      return validConnection(raw);
    })
    .finally(() => {
      nativePromise = null;
    });
  return nativePromise;
}
function connect() {
  if (connectionPromise) return connectionPromise;
  connectionPromise = connectOnce().finally(() => {
    connectionPromise = null;
  });
  return connectionPromise;
}
async function connectOnce() {
  const next = await nativeConnect();

  if (
    ws?.readyState === WebSocket.OPEN &&
    connection?.origin === next.origin &&
    connection?.token === next.token
  )
    return next;
  connection = next;
  ws?.close();
  const peer = (ws = new WebSocket(
    connection.origin.replace('http:', 'ws:') +
      '/browser?token=' +
      encodeURIComponent(connection.token),
  ));
  peer.onopen = () => {
    clearTimeout(reconnectTimer);
    reconnectDelay = 1500;
    sendTabs();
    notifyPanels({
      type: 'service-connection',
      origin: next.origin,
      token: next.token,
    });
  };
  peer.onmessage = async (event) => {
    let m: z.output<typeof callShape> | undefined;
    try {
      m = callShape.parse(JSON.parse(event.data));
      if (m.type !== 'call') return;
      const result = await browserCall(m.tabId, m.name, m.args);
      if (peer.readyState === 1) peer.send(JSON.stringify({ type: 'result', id: m.id, result }));
    } catch (error) {
      if (m?.id && peer.readyState === 1)
        peer.send(JSON.stringify({ type: 'result', id: m.id, result: null, error: errorText(error) }));
    }
  };
  peer.onclose = () => {
    if (ws !== peer) return;
    for (const id of pendingPicks.keys()) cancelPending(id);
    notifyPanels({
      type: 'service-status',
      error: 'Piko service disconnected. Waiting for it to reconnect…',
    });
    scheduleReconnect();
  };
  await new Promise((resolve, reject) => {
    peer.addEventListener('open', resolve, { once: true });
    peer.addEventListener('error', () => reject(new Error('Terminal server unavailable')), {
      once: true,
    });
  });
  return connection;
}
chrome.runtime.onConnect.addListener((port) => {
  if (!['piko-panel','piko-bug'].includes(port.name) || port.sender?.id !== chrome.runtime.id) return;
  let url;
  try {
    url = new URL(port.sender.url ?? '');
  } catch {
    return;
  }
  if (
    url.protocol !== 'chrome-extension:' ||
    url.hostname !== chrome.runtime.id ||
    url.pathname !== '/panel.html'
  )
    return;
  const tabId = Number(url.searchParams.get('tabId'));
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  if(port.name==='piko-bug'){
    const origin=allowed.get(tabId)?.boundOrigin;
    if(!origin || !/^https?:\/\//.test(origin)){
      port.postMessage({type:'error',message:'Open Piko on a linked HTTP(S) page to record.'});
      return;
    }
    void recordBug(port,tabId,origin,debug);
    return;
  }
  panels.add(port);
  port.onDisconnect.addListener(() => panels.delete(port));
  if (connection && ws?.readyState === WebSocket.OPEN)
    port.postMessage({
      type: 'service-connection',
      origin: connection.origin,
      token: connection.token,
    });
  // A long-lived panel may outlive a service-worker restart. Re-pair from its
  // validated own tab, not only from the panel's first one-shot connect request.
  register(tabId)
    .then(connect)
    .catch((error) => {
      try {
        port.postMessage({ type: 'service-status', error: error.message });
      } catch {}
      scheduleReconnect();
    });
});
const browserEpoch = chrome.storage.session.get('pikoBrowserEpoch').then(async stored => {
  if (typeof stored.pikoBrowserEpoch === 'string') return stored.pikoBrowserEpoch;
  const epoch = crypto.randomUUID();
  await chrome.storage.session.set({pikoBrowserEpoch:epoch});
  return epoch;
});
function sendTabs() {
  const peer = ws;
  void browserEpoch.then(epoch => {
    if (ws === peer && peer?.readyState === 1) peer.send(JSON.stringify({ type: 'tabs', epoch, tabs: [...allowed.values()] }));
  }).catch(() => { /* Do not advertise tab bindings without a browser identity. */ });
}
async function register(tabId: number) {
  if (!Number.isInteger(tabId)) throw new Error('Invalid tab.');
  const tab = await chrome.tabs.get(tabId);
  allowed.set(tabId, {
    id: tabId,
    title: tab.title || '',
    url: tab.url || '',
    boundOrigin: originOf(tab.url),
  });
  await chrome.storage.session.set({ pikoNextTabs: [...allowed.values()] });
  sendTabs();
}
chrome.storage.session.get('pikoNextTabs').then(({ pikoNextTabs = [] }) => {
  const stored = tabShape.array().safeParse(pikoNextTabs);
  if (stored.success) for (const tab of stored.data) allowed.set(tab.id, tab);
});
// Calls a Chrome API that may throw synchronously or reject; always returns a promise.
function invoke<T>(call: () => Promise<T> | T) {
  try {
    return Promise.resolve(call());
  } catch (error) {
    return Promise.reject(error);
  }
}
const actionErrors = new Set<number>();
function quiet(call: () => unknown) {
  invoke(call).catch(() => {});
}
function reportActionError(tabId: number, error: unknown) {
  actionErrors.add(tabId);
  const reason = errorText(error).slice(0, 160);
  quiet(() => chrome.action.setBadgeBackgroundColor({ tabId, color: '#EF8A80' }));
  quiet(() => chrome.action.setBadgeText({ tabId, text: '!' }));
  quiet(() =>
    chrome.action.setTitle({
      tabId,
      title: `Piko could not open its panel (${reason}). Click the Piko icon again.`,
    }),
  );
}
function clearActionError(tabId: number) {
  if (!actionErrors.delete(tabId)) return;
  quiet(() => chrome.action.setBadgeText({ tabId, text: '' }));
  quiet(() => chrome.action.setTitle({ tabId, title: 'Open Piko' }));
}
chrome.action.onClicked.addListener((tab) => {
  const tabId = tab?.id;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return;
  // sidePanel.open needs this click's user gesture, which ends when the listener returns:
  // dispatch setOptions and open back to back here. Chrome applies them in call order.
  const configured = invoke(() =>
    chrome.sidePanel.setOptions({ tabId, path: 'panel.html?tabId=' + tabId, enabled: true }),
  );
  const opened = invoke(() => chrome.sidePanel.open({ tabId }));
  // Both rejections are observed here; a failed open is reported, never retried without a new click.
  Promise.all([configured, opened]).then(
    () => clearActionError(tabId),
    (error) => reportActionError(tabId, error),
  );
  register(tabId).catch(() => {});
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === 'piko:source-changed' && sender.frameId === 0 && sender.tab?.id !== undefined) {
    const tabId = sender.tab.id;
    const old = allowed.get(tabId);
    if (old && old.boundOrigin === originOf(sender.tab.url)) {
      allowed.set(tabId, { ...old, pageVersion: (old.pageVersion || 0) + 1 });
      sendTabs();
    }
    return;
  }
  if (message.type === 'connect' && sender.url?.startsWith(chrome.runtime.getURL('panel.html'))) {
    const own = Number(new URL(sender.url).searchParams.get('tabId'));
    if (own !== message.tabId) {
      respond({ error: 'Tab mismatch' });
      return;
    }
    register(own)
      .then(connect)
      .then(respond, (e) => respond({ error: e.message }));
    return true;
  }
  if (['panel:prepare-legacy','panel:release-legacy','panel:cancel-selection'].includes(message.type)) {
    const url = sender.url && new URL(sender.url);
    const {tabId,token} = message;
    if (!url || url.href.split('?')[0] !== chrome.runtime.getURL('panel.html') ||
        Number(url.searchParams.get('tabId')) !== tabId || !allowed.has(tabId) ||
        !z.uuid().safeParse(token).success) {
      respond({removed:false});
      return;
    }
    if(message.type==='panel:prepare-legacy') {
      const action=message.action;
      if((action!=='pick' && action!=='region') || pendingPicks.has(tabId) || legacyGestures.has(tabId)) { respond({ok:false}); return; }
      legacyGestures.set(tabId,{action,token,cancelled:false,claimed:false,expires:setTimeout(()=>releaseGesture(tabId,token),125000)});
      respond({ok:true}); return;
    }
    if(message.type==='panel:release-legacy') { releaseGesture(tabId,token); respond({ok:true}); return; }
    const gesture=legacyGestures.get(tabId);
    if(gesture && gesture.token===token && !gesture.claimed) { gesture.cancelled=true; respond({removed:true}); return; }
    if(pendingPicks.get(tabId)?.token!==token) { respond({removed:false}); return; }
    chrome.tabs.sendMessage(tabId,{type:'piko:cancel-pick',token})
      .then(reply=>respond({removed:reply?.removed === true}),()=>respond({removed:false}));
    return true;
  }
  if (!sender.tab || sender.tab.id === undefined) return;
  const pick = pendingPicks.get(sender.tab.id);
  if (pick && pick.token === message.token && ['piko:selected', 'piko:region', 'piko:pick-cancelled'].includes(message.type)) {
    clearTimeout(pick.timer);
    pendingPicks.delete(sender.tab.id);
    if (message.type === 'piko:pick-cancelled' || message.cancelled)
      pick.resolve({ cancelled: true });
    else if (message.type === 'piko:selected')
      pick.resolve({ element: message.element, url: sender.tab.url });
    else pick.resolve({ region: message.region, map: message.map, url: sender.tab.url });
  }
});
function cancelPending(tabId: number) {
  const pick = pendingPicks.get(tabId);
  if (!pick) return;
  clearTimeout(pick.timer);
  pendingPicks.delete(tabId);
  pick.resolve({ cancelled: true });
  void chrome.tabs.sendMessage(tabId, { type: 'piko:cancel-pick', token: pick.token }).catch(() => {});
}
chrome.tabs.onRemoved.addListener((id) => {
  cancelPending(id);
  releaseGesture(id);
  allowed.delete(id);
  sendTabs();
  chrome.storage.session.set({ pikoNextTabs: [...allowed.values()] });
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  const bound = allowed.get(id);
  if (!bound) return;
  if (change.url || change.status === 'loading') cancelPending(id);
  if (change.url || change.status === 'complete') {
    allowed.set(id, { ...bound, id, pageVersion: (bound.pageVersion || 0) + 1, title: tab.title || '', url: tab.url || '' });
    sendTabs();
  }
  // Never disable the panel for reload/debugger attachment; the terminal owns its lifecycle.
});
async function content(tabId: number, type: string, args: Params = {}): Promise<unknown> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch {
    throw new Error(
      'This page cannot be inspected. Open an HTTP(S) page or enable file URL access for local HTML. The terminal still works on blank tabs.',
    );
  }
  if ((type === 'pick' || type === 'pick-region') && pendingPicks.get(tabId)?.token !== args.token)
    return { cancelled: true };
  const result = await chrome.tabs.sendMessage(tabId, { type: 'piko:' + type, ...args });
  if (result?.error) throw new Error(result.error);
  return result;
}
async function debug<T>(tabId: number, fn: (send: Send) => Promise<T>) {
  if (debugLocks.has(tabId)) throw new Error('This tab’s debugger is busy. Stop any bug capture or wait for the current browser action, then retry.');
  debugLocks.add(tabId);
  let attached = false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attached = true;
    return await fn((method, params = {}) =>
      chrome.debugger.sendCommand({ tabId }, method, params),
    );
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    debugLocks.delete(tabId);
  }
}
async function browserCall(tabId: number, name: string, args: Params = {}) {
  const bound = allowed.get(tabId);
  if (!bound) throw new Error('Tab is not bound. Open the Piko toolbar icon on that tab.');
  if (name === 'cancel-pick') {
    const pick = pendingPicks.get(tabId);
    if (pick && pick.token === args.token) {
      clearTimeout(pick.timer);
      pendingPicks.delete(tabId);
      pick.resolve({ cancelled: true });
      await chrome.tabs.sendMessage(tabId, { type: 'piko:cancel-pick', token: pick.token }).catch(() => {});
    }
    return { cancelled: true };
  }
  if (name === 'pick' || name === 'region') {
    if (pendingPicks.has(tabId)) throw new Error('Finish or cancel the current selection first.');
    return new Promise((resolve, reject) => {
      const gesture=legacyGestures.get(tabId);
      const legacy= !args.token && gesture && !gesture.claimed && gesture.action===name ? gesture : undefined;
      if(legacy) {
        legacy.claimed=true;
        if(legacy.cancelled) { resolve({cancelled:true}); return; }
      }
      const token = typeof args.token === 'string' ? args.token : legacy?.token ?? crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingPicks.delete(tabId);
        content(tabId, 'cancel-pick', { token }).catch(() => {});
        reject(new Error('Selection timed out.'));
      }, 110000);
      pendingPicks.set(tabId, { token, resolve, timer });
      runBoundAction(tabId, name, { token }, bound).catch((error) => {
        clearTimeout(timer);
        if (pendingPicks.get(tabId)?.token === token) pendingPicks.delete(tabId);
        reject(error);
      });
    });
  }
  return runBoundAction(tabId, name, args, bound);
}
async function runBoundAction(tabId: number, name: string, args: Params, bound: z.output<typeof tabShape>) {
  const tab = await chrome.tabs.get(tabId);
  if (name === 'open_preview') {
    const target = new URL(z.string().parse(args.url));
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1')
      throw new Error('Invalid local preview URL.');
    bound.boundOrigin = target.origin;
    await chrome.tabs.update(tabId, { url: target.href });
    return { opened: true };
  }
  if (bound.boundOrigin !== originOf(tab.url))
    throw new Error(
      'This tab navigated to a different site. Click the Piko toolbar icon to bind the new page explicitly.',
    );
  if (!/^(https?:|file:)/.test(tab.url || ''))
    throw new Error(
      'Browser inspection is unavailable on this page. Open your app or HTML preview.',
    );
  if (name === 'source') return content(tabId, 'source');
  if (name === 'grid') return content(tabId, 'map', { limit: 80 });
  if (name === 'inspect') return content(tabId, 'inspect', { id: args.elementRef });
  if (name === 'component') {
    await content(tabId, 'locate', { id: args.elementRef });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: readComponent,
      args: [z.string().parse(args.elementRef)],
    });
    await content(tabId, 'inspect', { id: args.elementRef });
    return result;
  }
  if (name === 'styles') return content(tabId, 'styles', { id: args.elementRef });
  if (name === 'interaction') return content(tabId, 'interaction', args);
  if (name === 'refresh') {
    await chrome.tabs.reload(tabId);
    return { reloading: true };
  }
  if (name === 'frames') {
    const url = tab.url!;
    return debug(tabId, send => captureFrames(args, send, url, () => allowed.get(tabId)?.boundOrigin === bound.boundOrigin));
  }
  if (name === 'shot')
    return debug(tabId, async (send) => {
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      return {
        image: { mimeType: 'image/png', data: z.object({ data: z.string() }).parse(shot).data },
        url: tab.url,
      };
    });
  if (name === 'execute_js') {
    if (typeof args.code !== 'string' || args.code.length > 20000) throw new Error('Invalid code.');
    return debug(tabId, async (send) => {
      const raw = await send('Runtime.evaluate', {
        expression: '(async()=>{' + args.code + '\n})()',
        awaitPromise: true,
        returnByValue: true,
        timeout: 15000,
      });
      const result = z
        .object({
          exceptionDetails: z.object({ text: z.string().optional() }).optional(),
          result: z.object({ value: z.unknown().optional() }),
        })
        .parse(raw);
      if (result.exceptionDetails)
        throw new Error(result.exceptionDetails.text || 'JavaScript failed');
      return { value: result.result.value, url: tab.url };
    });
  }
  if (name === 'pick' || name === 'region')
    return content(tabId, name === 'pick' ? 'pick' : 'pick-region', args);
  throw new Error('Unknown browser operation.');
}
function originOf(url?: string) {
  try {
    const u = new URL(url ?? '');
    return u.protocol === 'file:' ? u.href : u.origin;
  } catch {
    return null;
  }
}
