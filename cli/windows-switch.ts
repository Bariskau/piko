import { lstat, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export async function selectWindowsRelease(base: string, target: string) {
  if (dirname(await realpath(target)) !== await realpath(join(base, 'releases'))) throw Error('Invalid release directory.');
  const current = join(base, 'current');
  const next = join(base, 'link-' + randomUUID());
  const backup = next + '-old';
  const prior = await lstat(current).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  if (prior && !prior.isSymbolicLink()) throw Error('Expected a Piko release junction.');
  await symlink(target, next, 'junction');
  try {
    if (prior) await rename(current, backup);
    try { await rename(next, current); }
    catch (e) { if (prior) await rename(backup, current); throw e; }
    if (prior) await unlink(backup);
  } finally { await unlink(next).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await selectWindowsRelease(process.argv[2], process.argv[3]);
}
