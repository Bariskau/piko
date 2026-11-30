// Run after installing this release in an isolated user home, using the bundled Node.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const storage = process.env.PIKO_NEXT_STORAGE;
const scratch = process.env.PIKO_SMOKE_DIRECTORY;
if (!storage || !scratch) throw Error('Supply an isolated installation, storage and test directory.');
const windows = process.platform === 'win32';
const root = dirname(process.execPath);
const entry = join(root, 'cli/piko.ts');
const project = join(scratch, 'example project');
// Keep fixtures in a synthetic home, outside PATH. Startup must discover both providers.
const providerHome = join(scratch, 'provider profile');
const toolsDir = windows ? join(providerHome, 'AppData/Roaming/npm') : join(providerHome, '.local/bin');
const providerLocal = join(providerHome, 'AppData/Local');
const codexDir = windows ? join(providerLocal, 'Programs/OpenAI/Codex/bin') : toolsDir;
await mkdir(project, {recursive:true});
await mkdir(toolsDir, {recursive:true});
await mkdir(codexDir, {recursive:true});
const env = {...process.env,
  ...(windows ? {USERPROFILE: providerHome, APPDATA: dirname(toolsDir), LOCALAPPDATA: providerLocal} : {PNPM_HOME: toolsDir}),
  PATH: windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin',
};
if (windows) delete (env as NodeJS.ProcessEnv).Path;
const fake = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--version')) { console.log('Piko fixture 1.0'); }
else if (process.argv.includes('--help')) { console.log('  --no-daemon'); }
else if (process.argv.includes('app-server')) {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const q = JSON.parse(line);
    if (q.id !== undefined) console.log(JSON.stringify({id:q.id, result:q.method === 'thread/start' ?
      {thread:{id:require('node:crypto').randomUUID()}} : {}}));
  });
} else {
  if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(2);
  const provider = process.argv.includes('--append-system-prompt') ? 'claude' : 'codex';
  if (provider === 'codex' && !process.argv.includes('--no-daemon')) process.exit(3);
  fs.writeFileSync(path.join(process.cwd(), provider + '.ready'), provider);
  process.stdin.resume();
}
`;
for (const name of ['claude','codex']) {
  const dir = name === 'codex' ? codexDir : toolsDir;
  const file = join(dir, name + (windows ? '.cjs' : ''));
  await writeFile(file, fake, {mode:0o755});
  if (windows) await writeFile(join(dir,name+'.cmd'), '@echo off\r\nnode "%~dp0' + name + '.cjs" %*\r\n');
}
const cli = (args: string[]) => execFileSync(process.execPath,[entry,...args],{cwd:project,env,encoding:'utf8',timeout:25000});
// Exercise the command the installer puts on PATH. Keep complex source arguments out of cmd.exe.
const bin = windows ? join(process.env.LOCALAPPDATA!, 'PikoCLI/bin') : join(homedir(), '.local/bin');
const installed = (action: '.' | 'status' | 'stop') => windows
  ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'piko.cmd', action], {
      cwd: project, env: {...env, PATH: bin + ';' + env.PATH}, encoding: 'utf8', timeout: 25000,
    })
  : execFileSync(join(bin, 'piko'), [action], {cwd: project, env, encoding: 'utf8', timeout: 25000});
const live: string[] = [];
let post: ((route:string, data:unknown) => Promise<{id:string}>) | undefined;
try {
  installed('.');
  installed('.');
  const connection = JSON.parse(await readFile(join(storage,'connection.json'),'utf8'));
  const headers = {Authorization:'Bearer '+connection.token,'Content-Type':'application/json'};
  post = async (route,data) => {
    const response = await fetch(connection.origin + '/api/' + route,{method:'POST',headers,body:JSON.stringify(data)});
    assert.ok(response.ok, route + ' ' + response.status + (response.ok ? '' : ' ' + await response.text()));
    return response.json();
  };
  const info = await (await fetch(connection.origin+'/api/bootstrap?history=cached',{headers})).json();
  assert.equal(info.projects.length,1);
  assert.equal(info.projects[0].path,await realpath(project));
  // Changing an executable on disk must be visible to Settings → General → check again.
  const first = join(toolsDir, windows ? 'claude.cmd' : 'claude');
  await rename(first, first + '.away');
  const check = async () => (await (await fetch(connection.origin + '/api/bootstrap?history=cached&providers=refresh', {headers})).json()).providers;
  try {
    assert.equal((await check()).find((p: {id:string}) => p.id === 'claude').available, false);
  } finally {
    await rename(first + '.away', first);
  }
  assert.equal((await check()).find((p: {id:string}) => p.id === 'claude').available, true);
  for (const provider of ['claude','codex']) {
    const discovered = info.providers.find((item: {id:string}) => item.id === provider);
    assert.ok(discovered?.available, discovered?.error || provider + ' discovery failed');
    assert.equal(info.settings[provider+'Path'] || '', '');
    assert.equal(discovered.version, 'Piko fixture 1.0');
    assert.equal(await realpath(discovered.path), await realpath(join(provider === 'codex' ? codexDir : toolsDir,provider+(windows?'.cjs':''))));
    const session = await post('sessions/create',{projectId:info.projects[0].id,provider});
    live.push(session.id);
    let ready = '';
    for (let i=0;i<100 && !ready;i++) {
      ready = await readFile(join(project,provider+'.ready'),'utf8').catch(()=>'');
      if (!ready) await wait(100);
    }
    assert.equal(ready,provider);
  }
  assert.throws(() => installed('stop'), /Finish live terminals/);
  const message = Buffer.from('{"type":"connect"}');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(message.length);
  const host = windows ? 'cmd.exe' : join(root,'native-host');
  const result = execFileSync(host,windows ? ['/d','/c','native-host.cmd'] : [],{cwd:root,env,input:Buffer.concat([length,message]),timeout:12000});
  assert.equal(result.readUInt32LE(),result.length-4);
  assert.equal(JSON.parse(result.subarray(4).toString()).origin,connection.origin);
  cli(['source','run','--',process.execPath,'-e','require("node:fs").writeFileSync("source.ready","ok")']);
  assert.equal(await readFile(join(project,'source.ready'),'utf8'),'ok');
  const original = join(project, 'landing.html');
  const html = '<h1>Hello</h1>';
  await writeFile(original, html);
  const adapter: typeof import('../server/source/source-runtime.ts') =
    (await import(pathToFileURL(join(root, 'build/source-adapter/source-runtime.cjs')).href)).default;
  assert.match(adapter.transformSource(html, original, project)?.code || '', /data-piko-source=/);
  const { FileWorkspaces }: typeof import('../server/file-workspaces.ts') =
    await import(pathToFileURL(join(root, 'server/file-workspaces.ts')).href);
  const copies = new FileWorkspaces(join(scratch, 'html data'));
  try {
    const copy = await copies.import('release-smoke', original);
    await writeFile(join(copy.path, 'landing.html'), '<h1>Edited</h1>');
    assert.equal(await readFile(original, 'utf8'), html);
    assert.equal((await fetch(copy.url, {redirect:'manual'})).status, 302);
    const exported = await fetch(await copies.export('release-smoke', copy.id));
    assert.equal(exported.status, 200);
    assert.equal(Buffer.from(await exported.arrayBuffer()).readUInt32LE(), 0x04034b50);
  } finally { await copies.close(); }
  console.log('PASS '+process.platform+' '+process.arch+': project, Chrome host, Claude/Codex PTYs, source marker and HTML import/export');
} finally {
  for (const id of live) await post?.('sessions/close',{id}).catch(()=>{});
  for (let n=0;n<40;n++) {
    if (!installed('status').includes('0 live terminals') && n<39) { await wait(100); continue; }
    installed('stop'); break;
  }
}
