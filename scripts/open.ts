import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { defaultStorage } from '../server/store.ts';
const { origin, token } = JSON.parse(
  await readFile(join(process.env.PIKO_NEXT_STORAGE || defaultStorage, 'connection.json'), 'utf8'),
);
execFile('/usr/bin/open', [origin + '/#token=' + token]);
