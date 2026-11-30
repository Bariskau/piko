import { z } from 'zod';
import { route, type ApiContext, id, dimensions } from '../contracts.ts';
import { json } from '../responses.ts';
import { originOf } from '../../browser.ts';

export function sessionsRoutes({ sessions, browser }:ApiContext) {
  return {
    '/api/sessions/create': route(z.object({provider:z.enum(['claude','codex']),projectId:id,resume:z.boolean().optional(),...dimensions}), async (data, response) => {
      if (data.tabId != null && !browser.tabs.has(data.tabId))
        throw new Error('The page is no longer bound. Reopen the panel on your page.');
      return json(response, await sessions.create(data));
    }),
    '/api/sessions/resume': route(z.object({id,...dimensions}), async (data, response) => {
      if (data.tabId != null && !browser.tabs.has(data.tabId))
        throw new Error('The page is no longer bound. Reopen the panel on your page.');
      return json(response, await sessions.resume(data));
    }),
    '/api/sessions/close': route(z.object({id}), async (data, response) => {
      sessions.close(data.id);
      return json(response, { ok: true });
    }),
    '/api/sessions/reconnect': route(z.object({id,tabId:z.number().int().positive(),startedAt:z.string()}), async (data,response) => {
      const s = sessions.get(data.id);
      const tab = browser.tabs.get(data.tabId);
      if (s.startedAt !== data.startedAt || s.status !== 'live' || s.idle.attached ||
          !browser.peer || !tab || typeof tab.boundOrigin !== 'string' || !tab.url ||
          !/^(https?:|file:)/i.test(tab.url) || originOf(tab.url) !== tab.boundOrigin || s.tabId === null || browser.tabs.has(s.tabId) || browser.pending.size)
        throw Error('Cannot move this terminal. Check that the previous tab is disconnected and open Piko from the toolbar on this page.');
      s.tabId = data.tabId;
      s.idle.touch();
      return json(response,{ok:true});
    }),
    '/api/sessions/interrupt': route(z.object({id,activityId:z.unknown()}), async (data, response) => {
      return json(response, {
        ok: true,
        interrupted: await sessions.interrupt(data.id, data.activityId),
      });
    }),
    '/api/sessions/command': route(z.object({id,action:z.string()}), async (data, response) => {
      return json(response, sessions.command(data.id, data.action));
    }),
  };
}
