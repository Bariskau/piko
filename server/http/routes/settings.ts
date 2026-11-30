import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { route, type ApiContext, id } from '../contracts.ts';
import { json } from '../responses.ts';

export function settingsRoutes({ store, skills, bootstrap, invalidateProviders }:ApiContext) {
  return {
    '/api/settings': route(z.record(z.string(),z.unknown()), async (data, response) => {
      for (const [key, value] of Object.entries(data)) {
        if (
          !['defaultProvider', 'claudePath', 'codexPath'].includes(key) ||
          typeof value !== 'string'
        )
          throw new Error('Invalid setting');
        if (key === 'defaultProvider' && !['claude', 'codex'].includes(value))
          throw new Error('Unknown provider');
        if (key !== 'defaultProvider' && value && !isAbsolute(value))
          throw new Error('Use an absolute CLI path');
        store.data.settings[key] = value;
      }
      invalidateProviders();
      await store.save();
      return json(response, await bootstrap());
    }),
    '/api/skills': route(z.object({}), async (data, response) => {
      return json(response, await skills.list());
    }),
    '/api/skills/toggle': route(z.object({id,enabled:z.boolean()}), async (data, response) => {
      return json(response, await skills.toggle(data.id, data.enabled));
    }),
    '/api/skills/save': route(z.object({content:z.string(),id:id.optional()}), async (data, response) => json(response, await skills.saveYaml(data.content, data.id))),
    '/api/skills/delete': route(z.object({id}), async (data, response) => json(response, await skills.remove(data.id))),
  };
}
