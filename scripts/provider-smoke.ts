// Run with the installed Piko runtime and an npm prefix containing real providers.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const prefix = process.argv[2];
if (!prefix || !isAbsolute(prefix)) throw Error('Pass the absolute npm prefix containing the test CLIs.');
const home = await mkdtemp(join(tmpdir(), 'piko-provider-'));
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData/Local'), APPDATA: join(home, 'AppData/Roaming'),
  CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
  npm_config_prefix: prefix,
});
process.env.PATH = process.platform === 'win32'
  ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin';
await mkdir(process.env.CODEX_HOME!, {recursive:true});
const root = dirname(process.execPath);
const { createApp }: typeof import('../server/main.ts') = await import(pathToFileURL(join(root, 'server/main.ts')).href);
const app = await createApp({storage:join(home, 'storage'), legacySkillsPath:null});
try {
  const project = await app.store.addProject(home);
  const response = await fetch(app.origin + '/api/bootstrap?history=cached', {
    headers:{Authorization:'Bearer ' + app.token},
  });
  assert.ok(response.ok);
  const boot = await response.json();
  for (const provider of ['claude', 'codex'] as const) {
    const info = boot.providers.find((item: {id:string}) => item.id === provider);
    assert.ok(info?.available, info?.error);
    const entry = relative(await realpath(prefix), await realpath(resolve(info.path)));
    assert.ok(!isAbsolute(entry) && entry !== '..' && !entry.startsWith('..' + sep));
    assert.equal(boot.settings[provider + 'Path'] || '', '');
    const session = await app.sessions.create({provider, projectId:project.id});
    try {
      await wait(1800);
      assert.equal(app.sessions.get(session.id).status, 'live');
    } finally {
      const exited = once(app.sessions, 'exit', { signal: AbortSignal.timeout(15000) });
      app.sessions.close(session.id);
      const [closedId] = await exited;
      assert.equal(closedId, session.id);
    }
    console.log(provider + ' ' + info.version + ' discovered, opened and closed in a PTY');
  }
} finally { await app.close(); }
