import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { route, type ApiContext, id, tabId } from '../contracts.ts';
import { json } from '../responses.ts';

export function projectsRoutes({ store, pick, workspaces, browser, projectsChanged }:ApiContext) {
  return {
    '/api/projects/register': route(z.object({
      path: z.string().max(4096).regex(/^[^\x00-\x1f\x7f]+$/).refine(isAbsolute, 'Expected an absolute directory path.'),
    }), async ({path}, response) => {
      const project = await store.addProject(path);
      projectsChanged();
      return json(response, { id: project.id });
    }),
    '/api/projects/pick': route(z.object({ mode: z.enum(['project','html']).optional() }), async (data, response) => {
      const [path] = await pick(data.mode ?? 'project');
      if (path && data.mode === 'html') {
        const owner = randomUUID();
        const copy = await workspaces.import(owner, path);
        return json(response, await store.addProject(copy.path, {
          name: copy.name, kind: 'html', workspaceId: copy.id, owner,
        }));
      }
      return json(response, path ? await store.addProject(path) : null);
    }),
    '/api/projects/remove': route(z.object({id}), async (data, response) => {
      store.project(data.id);
      if (store.data.sessions.some((s) => s.projectId === data.id && s.status === 'live'))
        throw new Error('Close this project’s live terminals before removing it.');
      store.data.projects = store.data.projects.filter((p) => p.id !== data.id);
      await store.save();
      return json(response, { ok: true });
    }),
    '/api/preview': route(z.object({projectId:id,tabId:tabId.nullish()}), async (data, response) => {
      const project = store.project(data.projectId);
      if (project.kind !== 'html') throw new Error('Use your project’s normal development URL.');
      if(!project.owner || !project.workspaceId) throw Error('HTML workspace metadata is incomplete.');
      const w = await workspaces.describe(project.owner, project.workspaceId);
      if (typeof data.tabId === 'number' && browser.tabs.has(data.tabId)) {
        await browser.callTab(data.tabId, 'open_preview', { url: w.url });
        return json(response, { url: w.url, opened: true });
      }
      return json(response, { url: w.url });
    }),
    '/api/export': route(z.object({projectId:id}), async (data, response) => {
      const project = store.project(data.projectId);
      if (project.kind !== 'html') throw new Error('Only copied HTML workspaces can be exported.');
      if(!project.owner || !project.workspaceId) throw Error('HTML workspace metadata is incomplete.');
      return json(response, { url: await workspaces.export(project.owner, project.workspaceId) });
    }),
  };
}
