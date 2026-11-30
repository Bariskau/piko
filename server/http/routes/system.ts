import { z } from 'zod';
import { route, type ApiContext } from '../contracts.ts';
import { json } from '../responses.ts';

export function systemRoutes({ close, onShutdown }:ApiContext) {
  return {
    '/api/shutdown': route(z.object({confirm:z.boolean().optional()}), async (data, response) => {
      if (data.confirm !== true)
        throw new Error('Confirm stopping Piko and its live terminals first.');
      response.once('finish', () =>
        setImmediate(() =>
          close()
            .then(() => onShutdown?.())
            .catch((error) => console.error('Piko shutdown failed:', error.message)),
        ),
      );
      return json(response, { stopping: true });
    }),
  };
}
