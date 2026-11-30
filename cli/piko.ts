import { choose, type Action, type MenuItem } from './menu.ts';
import { windowsDirectory } from '../server/platform.ts';
import { version } from '../server/meta.ts';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { sourceRunPlan, sourceUsage } from '../server/source/source-run.ts';
import { registerDevHost } from './dev-host.ts';

import * as control from '../server/service-control.ts';
type Service = NonNullable<Awaited<ReturnType<typeof control.current>>>;
const command = process.argv[2];
const extension =
  process.env.PIKO_EXTENSION_FOLDER ||
  join(fileURLToPath(new URL('..', import.meta.url)), 'build/extension');
function status(service: Service | null) {
  if (!service) return 'Service stopped. Run: piko';
  if (!service.compatible) return 'Another Piko build is running. Quit that build first.';
  return `Piko ${service.version} · service running · Chrome ${service.browserConnected ? 'connected' : 'waiting'} · ${service.activeTerminals} live terminals`;
}
async function stopIdle() {
  const service = await control.current();
  if (!service) return;
  if (!service.compatible || service.activeTerminals)
    throw Error('Finish live terminals and quit the owning Piko build before stopping.');
  await control.stop(true);
}
async function main() {
  if (command === 'source') {
    const args = process.argv.slice(2);
    const separator = args.indexOf('--');
    if ((separator < 0 ? args : args.slice(0, separator)).some(a => a === '-h' || a === '--help'))
      return console.log(sourceUsage);
    const plan = await sourceRunPlan(args);
    console.error(plan.launch
      ? 'Starting your command with the source adapter. Verify Source Link in the extension.'
      : 'Starting your dev command. Open the app in Chrome to inspect it with Piko.');
    process.chdir(plan.root);
    if (process.platform === 'win32') {
      const child = spawn(plan.binary, plan.args.slice(1), { cwd: plan.root, env: plan.env, stdio: 'inherit' });
      process.exitCode = await new Promise<number>((done, fail) => {
        child.once('error', fail);
        child.once('exit', code => done(code ?? 1));
      });
      return;
    }
    if (!process.execve) throw Error('Source run requires Node with execve support.');
    process.execve(plan.binary, plan.args, plan.env);
    return;
  }
  if (command === 'status') return console.log(status(await control.current()));
  if (command === 'stop') return stopIdle();
  if (command === 'extension') return console.log(extension);
  if (command === '.') {
    if (process.argv.length !== 3) throw Error('Usage: piko .');
    const service = await control.start({ activate: true });
    const path = process.cwd();
    const response = await fetch(service.origin + '/api/projects/register', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (!response.ok) throw Error('Could not register the current folder. Check the Piko service version and folder access.');
    console.log('Choose this project in the Piko folder menu: ' + path);
    return;
  }
  const dev = command === 'dev';
  if (command && command !== 'start' && !dev)
    throw Error('Usage: piko [.|start|status|stop|extension|dev|source run]');
  if (dev) {
    if ((await control.current())?.compatible === false)
      throw Error(
        'Quit the other Piko build after finishing its terminals, then run npm run dev again.',
      );
    await registerDevHost(fileURLToPath(new URL('../build/native-host-dev.mjs', import.meta.url)));
  }
  let service: Service | null = await control.start({ activate: true });
  if (!stdin.isTTY || !stdout.isTTY || command === 'start') return console.log(status(service));
  let last: Action | undefined,
    notice = '';
  for (;;) {
    const api = async (action: 'status' | 'apply') => {
      if (!service?.compatible) throw Error('Compatible service required.');
      const response = await fetch(service.origin + '/api/update/' + action, {
        method: action === 'status' ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' },
        body: action === 'apply' ? '{}' : undefined,
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.error || 'Update failed.');
      return data;
    };
    const update = !dev && service?.compatible ? await api('status') : null;
    const items: MenuItem[] = [
      ...(update?.available
        ? [
            {
              action: 'update' as const,
              label: 'Update to ' + update.latest + ' (current: ' + version + ')',
            },
          ]
        : []),
      { action: 'extension', label: 'Show extension folder' },
      { action: 'refresh', label: 'Refresh status' },
      { action: 'leave', label: 'Leave running in background' },
      { action: 'stop', label: 'Stop service and exit' },
    ];
    const details = service?.compatible
      ? [
          'Server: ' + service.origin,
          'Chrome: ' +
            (service.browserConnected ? 'connected' : 'waiting for extension') +
            '   ·   Live terminals: ' +
            service.activeTerminals,
        ]
      : [status(service)];
    if (notice) details.push(notice);
    else if (update?.error) details.push('Update check: ' + update.error);
    const choice = await choose(
      ' Piko CLI  (v' + version + ')' + (dev ? '  ·  dev' : ''),
      details,
      items,
      last ?? items[0].action,
    );
    last = choice;
    notice = '';
    if (choice === 'leave') break;
    if (choice === 'stop') {
      try {
        await stopIdle();
        break;
      } catch (error) {
        notice = error instanceof Error ? error.message : 'Could not stop service.';
      }
    }
    if (choice === 'extension') {
      try {
        if (process.platform === 'win32') spawn(join(windowsDirectory, 'explorer.exe'), [extension], { stdio: 'ignore' }).on('error', () => console.log(extension)).unref();
        else if (process.platform === 'linux') execFileSync('xdg-open', [extension]);
        else execFileSync('/usr/bin/open', ['-R', extension]);
        notice = 'Choose Load unpacked at chrome://extensions and select this folder.';
      } catch {
        notice = 'Open folder: ' + extension;
      }
    }
    if (choice === 'update' && update?.available) {
      const result = await api('apply');
      if (result.restarting) {
        console.log('Switching releases.');
        break;
      }
      console.log(result.message);
    }
    service = await control.current();
  }
}
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Piko failed.');
  process.exitCode = 1;
}
