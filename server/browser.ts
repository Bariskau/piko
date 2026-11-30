import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolveSourceHints } from './source/resolve.ts';
import { SelectionStore } from './selection-store.ts';
import type {WebSocket} from 'ws';
import type {Sessions} from './sessions.ts';
import {z} from 'zod';
const tabInfo=z.looseObject({id:z.number().int(),title:z.string().optional(),url:z.string().optional(),boundOrigin:z.string().nullish(),pageVersion:z.number().int().nonnegative().optional()});
const peerMessage=z.discriminatedUnion('type',[
  z.object({type:z.literal('tabs'),tabs:z.array(tabInfo),epoch:z.string().uuid().optional()}),
  z.object({type:z.literal('result'),id:z.string(),error:z.string().nullish(),result:z.unknown().optional()}).refine(message=>Object.hasOwn(message,'result') || !!message.error),
]);
const captured=z.looseObject({cancelled:z.boolean().optional(),label:z.string().optional(),
  element:z.looseObject({id:z.string().optional(),tag:z.string().optional(),text:z.string().optional(),label:z.string().optional()}).nullish(),
  image:z.object({data:z.string(),mimeType:z.string()}).optional(),
});
type Tab=z.output<typeof tabInfo>;
type Kind='pick'|'grid'|'shot'|'region';

export class BrowserBridge extends EventEmitter {
  sessions:Sessions;
  peer:Pick<WebSocket,'readyState'|'send'|'close'>|null=null;
  private epoch: string | undefined;
  tabs=new Map<number,Tab>();
  pending=new Map<string,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  selectionStore:SelectionStore;
  constructor({ storage, sessions }:{storage:string;sessions:Sessions}) {
    super();
    this.sessions=sessions;
    this.selectionStore = new SelectionStore(storage);
  }
  status() {
    const tab = [...this.tabs.values()].at(-1);
    return { connected: !!this.peer && !!tab, ...(tab || {}) };
  }
  attach(peer:WebSocket) {
    if (this.peer) this.peer.close(1000, 'Replaced by new extension connection');
    this.tabs.clear();
    this.peer = peer;
    peer.on('message', (raw) => {
      if (this.peer !== peer) return;
      try {
        const m = peerMessage.parse(JSON.parse(raw.toString()));
        if (m.type === 'tabs') {
          if (this.epoch !== m.epoch) {
            for (const s of this.sessions.live.values()) {
              // Chrome can reuse a numeric tab ID after restart. Keep the PTY,
              // but never let the new page inherit browser access.
              if (s.tabId !== null) s.tabId = -1;
            }
          }
          this.epoch = m.epoch;
          this.tabs = new Map(m.tabs.map(t=>[t.id,t]));
          this.emit('change');
        }
        if (m.type === 'result') {
          const req = this.pending.get(m.id);
          if (req) {
            clearTimeout(req.timer);
            this.pending.delete(m.id);
            m.error ? req.reject(new Error(m.error)) : req.resolve(m.result);
          }
        }
      } catch {
        peer.close(1008, 'Invalid browser response');
      }
    });
    peer.on('close', () => {
      if (this.peer !== peer) return;
      this.peer = null;
      this.tabs.clear();
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(new Error('Browser disconnected. Reopen the Piko panel.'));
      }
      this.pending.clear();
      this.emit('change');
    });
    this.emit('change');
  }
  // Read-only preflight for one panel: whether this session's own bound tab can be inspected
  // from it. Never rebinds, never touches the tab and never returns a URL.
  context(sessionId:string, panelTabId:number|null) {
    const bound = this.sessions.get(sessionId).tabId;
    if (bound === null)
      return {
        ready: false,
        state: 'unbound',
        message:
          'This conversation is not linked to a Chrome tab. Open Piko from the Chrome toolbar on your page and start a new conversation there.',
      };
    const tab = this.peer ? this.tabs.get(bound) : undefined;
    if (bound !== panelTabId) {
      const title = tab ? displayTitle(tab) : null;
      return {
        ready: false,
        state: 'other-tab',
        canReconnect: !!this.peer && !tab && panelTabId !== null && this.tabs.has(panelTabId),
        ...(title ? { title } : {}),
        message: tab
          ? 'This conversation is linked to a different Chrome tab. Return to that tab and open Piko, or start a new conversation here.'
          : 'The previous Chrome tab is no longer connected. Continue here to keep the same terminal, or close it to release memory.',
      };
    }
    if (!tab)
      return {
        ready: false,
        state: 'disconnected',
        message:
          'Chrome is not connected to this tab. Click the Piko icon in the Chrome toolbar on this page, then check again.',
      };
    if (!/^(https?:|file:)/i.test(tab.url || ''))
      return {
        ready: false,
        state: 'unsupported',
        message:
          'This page cannot be inspected. Open an HTTP(S) page or a local HTML file in this tab, then check again. The terminal keeps working here.',
      };
    // The extension refuses actions once the tab left the site it was linked on; only the user
    // clicking the Piko icon on the new page links it again.
    if (typeof tab.boundOrigin === 'string' && originOf(tab.url || '') !== tab.boundOrigin)
      return {
        ready: false,
        state: 'page-changed',
        message:
          'This tab moved to a different site since Piko was linked to it. To use browser tools on this page, click the Piko icon in the Chrome toolbar here, then check again.',
      };
    return { ready: true, state: 'ready', pickerCancel: true };
  }
  call(sessionId:string, name:string, args:Record<string,unknown> = {}) {
    const s = this.sessions.get(sessionId);
    return this.callTab(s.tabId, name, args);
  }
  callTab(tabId:number|null, name:string, args:Record<string,unknown> = {}) {
    const peer=this.peer;
    if (!peer || tabId===null || !this.tabs.has(tabId))
      throw new Error('No browser tab bound. Open Piko from the Chrome toolbar on your page.');
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error('Browser request timed out. Retry on the bound tab.'));
        },
        name === 'pick' || name === 'region' ? 120000 : 20000,
      );
      this.pending.set(id, { resolve, reject, timer });
      peer.send(JSON.stringify({ type: 'call', id, tabId, name, args }));
    });
  }
  async capture(sessionId:string, action:Kind|'frames', token?:string, signal?:AbortSignal) {
    const result = captured.parse(await this.call(sessionId, action === 'frames' ? 'region' : action, token ? { token } : {}));
    if (signal?.aborted || result?.cancelled) return { message: 'Selection cancelled.' };
    if (action === 'frames') {
      const sheet = captured.parse(await this.call(sessionId, 'frames', {region:result.region}));
      Object.assign(result,sheet,{label:'Animation frames'});
    }
    if (action === 'pick' && result.element?.id) {
      try {
        const component = await this.call(sessionId, 'component', {
          elementRef: result.element.id,
        });
        const session = this.sessions.get(sessionId),
          project = this.sessions.store.project(session.projectId);
        result.component = await resolveSourceHints(project.path, component);
      } catch (e) {
        result.sourceError = e instanceof Error ? e.message : 'Unknown source error';
      }
    }
    if (['pick', 'region'].includes(action)) {
      try {
        const screenshot = captured.parse(await this.call(sessionId, 'shot'));
        result.image = screenshot.image;
      } catch (e) {
        result.screenshotError = e instanceof Error ? e.message : 'Unknown screenshot error';
      }
    }
    if (signal?.aborted) return { message: 'Selection cancelled.' };
    const {image,...details}=result;
    const selection = {
      id: randomUUID(),
      kind: action === 'frames' ? 'region' as const : action,
      label: result.element?.tag
        ? `${result.element.tag} · ${result.element.text || result.element.label || 'element'}`
        : result.label || action,
      createdAt: new Date().toISOString(),
      details,
      ...(image ? {image} : {}),
    };
    const saved = await this.selectionStore.save(sessionId, selection);
    this.emit('selection', { sessionId, selection: saved });
    return { selection: saved };
  }
  async selections(session:string) {
    return this.selectionStore.list(session);
  }
  async selection(session:string, id:string) {
    return this.selectionStore.get(session, id);
  }
}

// As the extension compares sites: the origin, or the full URL for a local file.
export function originOf(url:string) {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? u.href : u.origin;
  } catch {
    return null;
  }
}

// A tab title safe to show in another tab's panel: plain text, bounded, and never a URL (Chrome
// falls back to the URL when a page has no title), so no query, hash or token can leak.
export function displayTitle(tab:{title?:string;url?:string}|null) {
  const title = String(tab?.title || '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(title) || /^[^\s/]+\.[^\s/]+\/\S*[?#]/.test(title)) return null;
  const url = String(tab?.url || '');
  for (const part of [url, url.split('#')[0], url.split('?')[0]])
    if (part && part.length > 8 && title.includes(part)) return null;
  try {
    const { search, hash } = new URL(url);
    for (const part of [search.slice(1), hash.slice(1), ...search.slice(1).split('&')])
      if (part.length >= 4 && title.includes(part)) return null;
  } catch {
    // Not a parsable URL: nothing of it to look for in the title.
  }
  return title.length > 80 ? title.slice(0, 79).trimEnd() + '…' : title;
}
