import { z } from 'zod';
import { routeShape, verb, type BugEvent, type BugReport } from '../server/bug-report.ts';

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
type Debug = (tab: number, work: (send: Send) => Promise<void>) => Promise<void>;
const req = z.object({
  requestId: z.string(),
  frameId: z.string(),
  type: z.string(),
  request: z.object({ method: z.string(), url: z.string() }),
});
const response = z.object({ requestId: z.string(), response: z.object({ status: z.number() }) });
const context = z.object({
  context: z.object({
    id: z.number(),
    origin: z.string(),
    auxData: z.object({ frameId: z.string(), isDefault: z.boolean() }),
  }),
});
const exception = z.object({
  exceptionDetails: z.object({
    executionContextId: z.number(),
    lineNumber: z.number().int().nonnegative(),
    exception: z.object({ className: z.string().optional() }).optional(),
  }),
});
const tree = z.object({
  frameTree: z.object({ frame: z.object({ id: z.string(), url: z.string() }) }),
});
type NetworkEvent = Extract<BugEvent, { kind: 'request' }>;

// One panel port owns one capture. No console arguments, exception messages, raw URLs,
// request headers or bodies enter the retained buffer, even before the user reviews it.
export async function recordBug(
  port: chrome.runtime.Port,
  tab: number,
  origin: string,
  debug: Debug,
) {
  const events: BugEvent[] = [],
    pending = new Map<string, NetworkEvent>();
  let frame = '',
    mainContext: number | undefined,
    recording = false,
    closed = false,
    ended: BugReport['end'] = 'stopped',
    omitted = 0;
  let start = performance.now(),
    wallStart = Date.now(),
    finished = false,
    done!: () => void;
  const stopped = new Promise<void>((r) => {
    done = r;
  });
  const elapsed = () => Math.min(86400000, Math.round(performance.now() - start));
  const stop = (reason: BugReport['end']) => {
    if (!finished) {
      finished = true;
      recording = false;
      ended = reason;
      done();
    }
  };
  const disconnect = () => {
    closed = true;
    stop('debugger disconnected');
  };
  const command = (msg: unknown) => {
    if (msg === 'stop') stop('stopped');
  };
  const navigation = (id: number, change: { url?: string; status?: string }) => {
    if (id === tab && (change.url || change.status === 'loading')) stop('navigation');
  };
  const detach = (target: chrome.debugger.Debuggee) => {
    if (target.tabId === tab) stop('debugger disconnected');
  };
  function add(e: BugEvent) {
    if (events.length < 100) events.push(e);
    else omitted++;
  }
  function event(target: chrome.debugger.Debuggee, method: string, data?: object) {
    if (target.tabId !== tab || !recording || ('sessionId' in target && target.sessionId)) return;
    if (
      method === 'Page.frameNavigated' &&
      z.object({ frame: z.object({ id: z.literal(frame) }) }).safeParse(data).success
    ) {
      stop('navigation');
      return;
    }
    if (method === 'Runtime.executionContextsCleared') {
      mainContext = undefined;
      return;
    }
    if (method === 'Runtime.executionContextCreated') {
      const c = context.safeParse(data).data?.context;
      if (c?.origin === origin && c.auxData.frameId === frame && c.auxData.isDefault)
        mainContext = c.id;
    } else if (method === 'Runtime.exceptionThrown') {
      if (!z.object({ timestamp: z.number().min(wallStart) }).safeParse(data).success) return;
      const d = exception.safeParse(data).data?.exceptionDetails;
      if (!d || d.executionContextId !== mainContext) return;
      const name = d.exception?.className;
      add({
        kind: 'error',
        at: elapsed(),
        category:
          name === 'TypeError' ||
          name === 'SyntaxError' ||
          name === 'RangeError' ||
          name === 'ReferenceError'
            ? name
            : 'Error',
        line: d.lineNumber + 1,
      });
    } else if (method === 'Runtime.consoleAPICalled') {
      if (!z.object({ timestamp: z.number().min(wallStart) }).safeParse(data).success) return;
      const d = z
        .object({ type: z.literal('error'), executionContextId: z.number() })
        .safeParse(data).data;
      if (d && d.executionContextId === mainContext)
        add({ kind: 'error', at: elapsed(), category: 'Console error' });
    } else if (method === 'Network.requestWillBeSent') {
      const d = req.safeParse(data).data;
      if (!d) return;
      if (pending.delete(d.requestId)) omitted++; // Redirects reuse a request id.
      if (d.frameId !== frame || !['XHR', 'Fetch'].includes(d.type)) return;
      if (pending.size >= 100) {
        omitted++;
        return;
      }
      let url: URL;
      try {
        url = new URL(d.request.url);
      } catch {
        return;
      }
      if (!['http:', 'https:'].includes(url.protocol)) return;
      pending.set(d.requestId, {
        kind: 'request',
        at: elapsed(),
        duration: 0,
        method: verb.safeParse(d.request.method).data ?? 'OTHER',
        site: url.origin === origin ? 'same-site' : 'external',
        path: routeShape(url),
        status: 0,
        failed: false,
      });
    } else if (method === 'Network.responseReceived') {
      const d = response.safeParse(data).data,
        p = d && pending.get(d.requestId);
      if (
        d &&
        p &&
        Number.isInteger(d.response.status) &&
        d.response.status >= 0 &&
        d.response.status <= 599
      )
        p.status = d.response.status;
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const id = z.object({ requestId: z.string() }).safeParse(data).data?.requestId;
      const p = id && pending.get(id);
      if (!id || !p) return;
      pending.delete(id);
      p.duration = elapsed() - p.at;
      p.failed = method === 'Network.loadingFailed';
      add(p);
    }
  }
  port.onDisconnect.addListener(disconnect);
  port.onMessage.addListener(command);
  chrome.tabs.onUpdated.addListener(navigation);
  const timer = setTimeout(() => stop('time limit'), 60000);
  try {
    await debug(tab, async (send) => {
      chrome.debugger.onDetach.addListener(detach);
      chrome.debugger.onEvent.addListener(event);
      try {
        await send('Page.enable');
        const f = tree.parse(await send('Page.getFrameTree')).frameTree.frame;
        if (new URL(f.url).origin !== origin || finished)
          throw Error('Tab changed before recording started.');
        frame = f.id;
        start = performance.now();
        wallStart = Date.now();
        recording = true;
        await send('Network.enable', { maxPostDataSize: 0 });
        await send('Runtime.enable');
        if (!closed && !finished) port.postMessage({ type: 'recording' });
        await stopped;
      } finally {
        chrome.debugger.onEvent.removeListener(event);
        chrome.debugger.onDetach.removeListener(detach);
      }
    });
    if (!closed)
      port.postMessage({
        type: 'preview',
        report: {
          events: events.sort((a, b) => a.at - b.at),
          duration: elapsed(),
          end: ended,
          omitted: omitted + pending.size,
        } satisfies BugReport,
      });
  } catch {
    if (!closed)
      port.postMessage({
        type: 'error',
        message:
          'Could not record this tab. Close any competing debugger and retry on the linked page.',
      });
  } finally {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(navigation);
    port.onDisconnect.removeListener(disconnect);
    port.onMessage.removeListener(command);
  }
}
