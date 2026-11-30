import { sourceGuide } from '../../source/source-guide.ts';
import { checkSourcePage } from '../../source/source-check.ts';
import { z } from 'zod';
import { route, type ApiContext, id } from '../contracts.ts';
import { json } from '../responses.ts';

export function sourceRoutes({ store, source, browser }:ApiContext) {
  async function change(project:{path:string}, action:()=>Promise<unknown>, response:import('node:http').ServerResponse) {
    let result;
    try {
      result = await action();
    } finally {
      // A failed startup can also have changed runtime state. The next explicit check must
      // not join a check already running when this action began.
      source.invalidateInspection(project.path);
    }
    return json(response, result);
  }
  return {
    '/api/source': route(z.discriminatedUnion('action',[
      z.object({action:z.literal('guide'),projectId:id}),
      z.object({action:z.literal('check'),projectId:id,tabId:z.number().int().positive().optional()}),
      z.object({action:z.literal('inspect'),projectId:id}),
      z.object({action:z.literal('stop'),projectId:id,confirm:z.boolean().optional()}),
      z.object({action:z.literal('docker'),projectId:id,confirm:z.boolean().optional(),container:id}),
      z.object({action:z.literal('local'),projectId:id,confirm:z.boolean().optional(),manager:id,script:id,hash:id}),
    ]), async (data, response) => {
      const project = store.project(data.projectId);
      if (project.kind === 'html')
        throw new Error(
          'HTML workspaces do not need a source adapter. Edit their copied HTML, CSS and JS directly.',
        );
      if (data.action === 'guide') return json(response, await sourceGuide(project.path));
      if (data.action === 'check') return json(response, await checkSourcePage(browser, project.path, data.tabId));
      if (data.action === 'inspect') return json(response, await source.inspect(project.path));
      if (data.confirm !== true) throw new Error('Confirm the startup change in Piko first.');
      if (data.action === 'docker')
        return change(project, () => source.activateDocker(project.path, data.container), response);
      if (data.action === 'local')
        return change(
          project,
          () => source.startLocal(project.path, data.manager, data.script, data.hash),
          response,
        );
      if (data.action === 'stop')
        return change(project, () => source.stopLocal(project.path), response);
      throw new Error('Unknown source action.');
    }),
  };
}
