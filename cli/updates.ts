import metadata from '../package.json' with {type:'json'};
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { releaseBase, windows, windowsPowerShell } from '../server/platform.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
// Release builds record their publishing repository in the staged package metadata.
export function releaseRepository(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]*\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(value) ? value : null;
}
const repository = releaseRepository(process.env.PIKO_RELEASE_REPOSITORY || metadata.pikoReleaseRepository);
export interface UpdateStatus { current: string; latest: string | null; available: boolean; error?: string }
let cached: { at: number; status: Promise<UpdateStatus> } | undefined;
function parts(v: string) {
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw Error('Invalid release version');
  return v.split('.').map(Number);
}
export function newer(latest: string, current: string) {
  const a = parts(latest), b = parts(current);
  const i = a.findIndex((n, idx) => n !== b[idx]);
  return i >= 0 && a[i] > b[i];
}
export function checkUpdate(current: string, force = false): Promise<UpdateStatus> {
  if (!repository) return Promise.resolve({current, latest:null, available:false});
  if (!force && cached && Date.now() - cached.at < 300000) return cached.status;
  const status = run('gh', ['release','view','--repo',repository,'--json','tagName','--jq','.tagName'], {timeout:10000})
    .then(({stdout}) => {
      const tag = stdout.trim();
      if (!tag.startsWith('v')) throw Error('Invalid release tag');
      const latest = tag.slice(1);
      return { current, latest, available: newer(latest, current) };
    }).catch(() => ({current, latest:null, available:false, error:'Cannot check GitHub. Check gh auth status and repository access.'}));
  cached = {at:Date.now(),status};
  return status;
}
export async function stageUpdate(current: string) {
  if (!repository) throw Error('No release repository configured for this build.');
  const status = await checkUpdate(current, true);
  if (!status.available || !status.latest) throw Error(status.error || 'No newer release.');
  const base = releaseBase;
  const active = await realpath(join(base,'current'));
  if (active !== await realpath(fileURLToPath(new URL('..', import.meta.url)))) throw Error('Update the installed CLI, not a development checkout.');
  const tag = 'v' + status.latest;
  const dir = await mkdtemp(join(tmpdir(),'piko-update-'));
  try {
    const installer = windows ? 'install.ps1' : 'install.sh';
    await run('gh',['release','download',tag,'--repo',repository,'--pattern',installer,'--dir',dir],{timeout:60000});
    if (windows) await run(windowsPowerShell,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',join(dir,installer),'-Stage'],{timeout:300000});
    else await run('/bin/sh',[join(dir,installer),'--stage'],{timeout:300000});
  } finally { await rm(dir,{recursive:true,force:true}); }
  const next = join(base,'releases',tag + '-' + process.arch);
  return async () => {
    const child = spawn(process.execPath,[fileURLToPath(new URL('./switch.ts',import.meta.url)),active,next,String(process.pid)],{detached:true,stdio:'ignore'});
    await new Promise<void>((resolve,reject) => {child.once('spawn',resolve);child.once('error',reject);});
    child.unref();
  };
}
