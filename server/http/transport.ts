import { WebSocketServer, type WebSocket } from 'ws';
import type {Server} from 'node:http';
import type {Sessions} from '../sessions.ts';
import type {BrowserBridge} from '../browser.ts';
import type {NativeActivity} from '../native-activity.ts';
import {z} from 'zod';
const terminalMessage=z.discriminatedUnion('type',[
  z.object({type:z.literal('attach'),id:z.string(),tabId:z.number().int().nullish(),cols:z.number(),rows:z.number()}),
  z.object({type:z.literal('input'),data:z.string()}),
  z.object({type:z.literal('resize'),cols:z.number(),rows:z.number()}),
]);
import { sameToken } from './responses.ts';
import { extensionOrigin } from '../extension-origin.ts';

export function createTransport({
  server,
  getOrigin,
  token,
  sessions,
  browser,
  events,
  assertPanelTab,
}: {server:Server;getOrigin:()=>string;token:string;sessions:Sessions;browser:BrowserBridge;events:Set<WebSocket>;assertPanelTab:(id:string,tabId?:number|null)=>void}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const origin = getOrigin();
    const url = new URL(req.url || '/', origin),
      isBrowser = url.pathname === '/browser';
    if (
      req.headers.host !== new URL(origin).host ||
      !sameToken(url.searchParams.get('token'), token) ||
      (isBrowser
        ? req.headers.origin !== extensionOrigin
        : req.headers.origin !== origin && req.headers.origin !== extensionOrigin)
    )
      return socket.destroy();
    if (!['/terminal', '/events', '/browser'].includes(url.pathname)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (isBrowser) {
        browser.attach(ws);
        return;
      }
      if (url.pathname === '/events') {
        events.add(ws);
        ws.on('close', () => events.delete(ws));
        return;
      }
      let attached = false,
        id:string|undefined;
      let detachViewer: (() => void) | undefined;
      const send = (m:unknown) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(m));
      };
      const output = (sid:string, data:string) => {
        if (sid === id) send({ type: 'output', data });
      };
      const exit = (sid:string, result:{exitCode:number;signal?:number}) => {
        if (sid === id) send({ type: 'state', status: 'exited', ...result });
      };
      const activity = (sid:string, state:NativeActivity['state']) => {
        if (sid === id) send({ type: 'state', status: sessions.get(sid).status, ...state });
      };
      ws.on('message', async (raw) => {
        try {
          const m = terminalMessage.parse(JSON.parse(raw.toString()));
          if (m.type === 'attach' && !attached) {
            assertPanelTab(m.id, m.tabId);
            attached = true;
            id = m.id;
            detachViewer = sessions.get(id).idle.attach();
            sessions.resize(id, m.cols, m.rows);
            await sessions.snapshot(id, (data, status, currentActivity) => {
              if (ws.readyState !== 1) return;
              send({ type: 'state', status: 'replaying' });
              send({ type: 'output', data });
              sessions.on('output', output);
              sessions.on('exit', exit);
              sessions.on('activity', activity);
              send({ type: 'state', status, ...currentActivity });
            });
          } else if (m.type === 'input' && id) sessions.input(id, m.data);
          else if (m.type === 'resize' && id) sessions.resize(id, m.cols, m.rows);
        } catch (e) {
          send({
            type: 'error',
            message: e instanceof Error ? e.message : 'Invalid terminal request.',
            ...(e instanceof Error && 'code' in e && e.code === 'other-tab' ? { code: e.code } : {}),
          });
        }
      });
      ws.on('close', () => {
        detachViewer?.();
        sessions.off('output', output);
        sessions.off('exit', exit);
        sessions.off('activity', activity);
      });
    });
  });
  return wss;
}
