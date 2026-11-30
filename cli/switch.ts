import { realpath, symlink, rename, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { releaseBase, windows } from '../server/platform.ts';
import { selectWindowsRelease } from './windows-switch.ts';
const [old, next, parent] = process.argv.slice(2);
const base = releaseBase, link = join(base,'current');
if (dirname(old)!==join(base,'releases') || dirname(next)!==dirname(old) || await realpath(link)!==old) throw Error('Release changed.');
for (let i=0;i<100;i++) {
  try { process.kill(Number(parent),0); } catch { break; }
  if (i===99) throw Error('Service still running.');
  await wait(150);
}
const dir = await mkdtemp(join(base,'switch-'));
async function select(release:string) {
  if (windows) {
    await selectWindowsRelease(base, release);
    execFileSync(join(release, 'node.exe'), [join(release, 'cli/piko.ts'), 'start'], {timeout:15000});
    return;
  }
  await symlink(release,join(dir,'link'));
  await rename(join(dir,'link'),link);
  execFileSync(join(link,'piko'),['start'],{timeout:15000});
}
try { await select(next); } catch { await select(old); } finally { await rm(dir,{recursive:true,force:true}); }
