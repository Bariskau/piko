import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { windowsDirectory } from '../server/platform.ts';
import { extensionOrigin } from '../server/extension-origin.ts';

// Register this checkout once. Never replace a host owned by an installed release.
export async function registerDevHost(bundle: string, home = homedir()) {
  const key = createHash('sha256').update(dirname(bundle)).digest('hex').slice(0, 16);
  const windows = process.platform === 'win32';
  const data = windows ? (process.env.LOCALAPPDATA || join(home, 'AppData/Local')) :
    process.platform === 'linux' ? (process.env.XDG_DATA_HOME || join(home, '.local/share')) : join(home, 'Library/Application Support');
  const hostDir = join(data, 'Piko CLI/dev-host', key);
  const launcher = join(hostDir, windows ? 'native-host.cmd' : 'native-host');
  await mkdir(hostDir, { recursive: true, mode: 0o700 });
  const program = join(hostDir, 'host.mjs');
  await copyFile(bundle, program + '.' + process.pid);
  await rename(program + '.' + process.pid, program);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const storage = process.env.PIKO_NEXT_STORAGE;
  const entry = pathToFileURL(join(dirname(bundle), '../server/native-host.ts')).href;
  const batchPath = (value: string) => {
    if (/["\r\n]/.test(value)) throw Error('Invalid Windows host path.');
    return value.replaceAll('%','%%');
  };
  await writeFile(
    launcher + '.' + process.pid,
    windows ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' +
      'set "PIKO_DEV_ENTRY_URL=' + batchPath(entry) + '"\r\n' +
      (storage ? 'set "PIKO_NEXT_STORAGE=' + batchPath(storage) + '"\r\n' : '') +
      '"' + batchPath(process.execPath) + '" "' + batchPath(program) + '"\r\n' :
    '#!/bin/sh\n' +
      'export PIKO_DEV_ENTRY_URL=' + quote(entry) + '\n' +
      (storage ? 'export PIKO_NEXT_STORAGE=' + quote(storage) + '\n' : '') +
      'exec ' +
      quote(process.execPath) +
      ' ' +
      quote(program) +
      '\n',
    { mode: 0o700 },
  );
  await rename(launcher + '.' + process.pid, launcher);
  const dir = windows ? hostDir : process.platform === 'linux'
    ? join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'google-chrome/NativeMessagingHosts')
    : join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
  const file = join(dir, 'local.piko.dev.json');
  const manifest = {
    name: 'local.piko.dev',
    description: 'Piko development CLI',
    path: launcher,
    type: 'stdio',
    allowed_origins: [extensionOrigin + '/'],
  };
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(file, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    const existing: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (
      existing &&
      typeof existing === 'object' &&
      'path' in existing &&
      existing.path === launcher &&
      'name' in existing &&
      existing.name === manifest.name &&
      'type' in existing &&
      existing.type === 'stdio' &&
      'allowed_origins' in existing &&
      Array.isArray(existing.allowed_origins) &&
      existing.allowed_origins.includes(extensionOrigin + '/')
    ) { /* this checkout already owns the manifest */ }
    else throw new Error(
      'Chrome already has a different Piko native host. Registration left unchanged: ' + file,
    );
  }
  if (windows) {
    const key = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\local.piko.dev';
    const reg = join(windowsDirectory, 'System32/reg.exe');
    const existing = spawnSync(reg, ['query', key, '/ve'], { windowsHide: true, encoding: 'utf8' });
    if (existing.error) throw existing.error;
    if (existing.status === 0) {
      const path = /\sREG_SZ\s+([^\r\n]+)/i.exec(existing.stdout)?.[1].trim();
      if (path && !relative(file, path)) return;
      throw Error('Chrome already has a different Piko development host registered.');
    }
    if (existing.status !== 1) throw Error('Could not read the Chrome development host registration.');
    execFileSync(reg, ['add', key, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], { windowsHide: true });
  }
}
