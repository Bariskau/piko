import { z } from 'zod';
import { route, type ApiContext, id, tabId } from '../contracts.ts';
import { json } from '../responses.ts';
import { randomUUID } from 'node:crypto';
import { join, basename } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { validatePaths } from '../../file-paths.ts';
import { paste } from '../../sessions.ts';

export function filesRoutes({ sessions, fileDrags, pickFiles, storage, assertPanelTab }:ApiContext) {
  async function insertPaths(id:string, paths:unknown, expectedSession = sessions.get(id)) {
    // Validate the entire selection first: never leave a partial draft on failure.
    const items = await validatePaths(paths);
    if (sessions.get(id) !== expectedSession)
      throw new Error('The terminal changed while adding paths. Drop or choose the items again.');
    if (items.length)
      sessions.input(id, paste(items.map((item) => JSON.stringify(item.path)).join(' ') + ' '));
    return {
      message: items.length
        ? 'File or folder paths passed to the native CLI prompt. Review the CLI input before sending.'
        : '',
    };
  }

  return {
    '/api/files/pick': route(z.object({id}), async (data, response) => {
      const target = sessions.get(data.id);
      if (target.status !== 'live') throw new Error('Start a terminal first.');
      return json(response, await insertPaths(data.id, await pickFiles('files'), target));
    }),
    '/api/files/drag-start': route(z.object({id,tabId}), async (data, response) => {
      assertPanelTab(data.id, data.tabId);
      if (sessions.get(data.id).status !== 'live') throw new Error('Start a terminal first.');
      return json(
        response,
        await fileDrags.prepare(data.id, data.tabId, sessions.get(data.id).token),
      );
    }),
    '/api/files/drop-paths': route(z.object({id,tabId,dragToken:id,items:z.unknown()}), async (data, response) => {
      assertPanelTab(data.id, data.tabId);
      const target = sessions.get(data.id);
      if (target.status !== 'live') throw new Error('Start a terminal first.');
      const paths = await fileDrags.consume(
        data.id,
        data.tabId,
        data.dragToken,
        data.items,
        target.token,
      );
      return json(response, await insertPaths(data.id, paths, target));
    }),
    '/api/files/drop': route(z.object({id,files:z.array(z.object({name:z.string(),data:z.string()}))}), async (data, response) => {
      const target = sessions.get(data.id);
      if (target.status !== 'live') throw new Error('Start a terminal first.');
      if (!Array.isArray(data.files) || !data.files.length || data.files.length > 20)
        throw new Error('Drop between 1 and 20 files.');
      const folder = join(storage, 'drops', data.id, randomUUID());
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const paths = [];
      for (const file of data.files) {
        if (
          typeof file.name !== 'string' ||
          typeof file.data !== 'string' ||
          file.data.length > 22 * 1024 * 1024
        )
          throw new Error('Invalid dropped file.');
        const name =
          basename(file.name)
            .replace(/[^\w. -]/g, '_')
            .slice(0, 180) || 'file';
        const path = join(folder, name);
        await writeFile(path, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: 0o600 });
        paths.push(path);
      }
      return json(response, await insertPaths(data.id, paths, target));
    }),
  };
}
