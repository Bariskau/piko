import { z } from 'zod';
import { route, type ApiContext, id, tabId } from '../contracts.ts';
import { json } from '../responses.ts';
import { paste } from '../../sessions.ts';
import { randomUUID } from 'node:crypto';
import { bugReport } from '../../bug-report.ts';

export function browserRoutes({ sessions, browser, assertPanelTab }:ApiContext) {
  return {
    '/api/browser/bug': route(z.object({sessionId:id,tabId,report:bugReport}), async (data, response) => {
      assertPanelTab(data.sessionId,data.tabId);
      const s=sessions.get(data.sessionId);
      if(s.tabId!==data.tabId || s.status!=='live')throw Error('Open the live conversation on its linked tab.');
      const saved=await browser.selectionStore.save(s.id,{id:randomUUID(),kind:'bug',label:'Bug capture',createdAt:new Date().toISOString(),details:data.report});
      browser.emit('selection',{sessionId:s.id,selection:saved});
      return json(response,saved);
    }),
    '/api/browser': route(z.object({sessionId:id,tabId:tabId.nullish(),pickerToken:z.uuid().optional(),action:z.enum(['refresh','pick','grid','shot','region','frames'])}), async (data, response) => {
      assertPanelTab(data.sessionId, data.tabId);
      if (data.action === 'refresh')
        return json(response, await browser.call(data.sessionId, 'refresh'));
      if (data.action === 'grid' || data.action === 'shot')
        return json(response, await browser.capture(data.sessionId, data.action));
      const tab = sessions.get(data.sessionId).tabId;
      const token = data.pickerToken ?? randomUUID();
      const aborted = new AbortController();
      const cancel = () => {
        if (response.writableEnded) return;
        aborted.abort();
        // The bridge may already be gone when HTTP closes.
        void Promise.resolve().then(()=>browser.callTab(tab, 'cancel-pick', { token })).catch(() => {});
      };
      response.once('close', cancel);
      try {
        return json(response, await browser.capture(data.sessionId, data.action, token, aborted.signal));
      } finally {
        response.off('close', cancel);
      }
    }),
    // Preflight only: the action itself still passes assertPanelTab above.
    '/api/browser/context': route(z.object({sessionId:id,tabId:tabId.nullable()}), async (data, response) =>
      json(response, browser.context(data.sessionId, data.tabId))),
    '/api/selections': route(z.object({sessionId:id}), async (data, response) => {
      return json(response, await browser.selections(data.sessionId));
    }),
    '/api/selections/add': route(z.object({id,selectionId:id}), async (data, response) => {
      const selection = await browser.selection(data.id, data.selectionId);
      sessions.input(data.id, paste(' ' + selection.reference + ' '));
      return json(response, { message: 'Selection reference inserted into the native prompt.' });
    }),
  };
}
