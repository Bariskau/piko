import { readFile, writeFile, mkdir, open, rmdir, stat, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultStorage } from './storage-path.ts';
import { version, protocol } from './meta.ts';
import { z } from 'zod';

export const storage = process.env.PIKO_NEXT_STORAGE || defaultStorage;
const runtimeRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const stoppedPath = join(storage, 'stopped.json');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const discovery = z.object({origin:z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),token:z.string().min(1),pid:z.number().int().positive()});
const statusReport = z.object({running:z.literal(true),version:z.string(),protocol:z.number().int(),runtimeRoot:z.string(),activeTerminals:z.number().int().nonnegative(),browserConnected:z.boolean()});
type Connection = z.output<typeof discovery>;
interface Ready extends Connection { running: true; compatible: true; version: string; activeTerminals: number; browserConnected: boolean }
interface Foreign { running: true; compatible: false }
type Service = Ready | Foreign;
function hasCode(e:unknown, code:string) { return e instanceof Error && 'code' in e && e.code === code; }

export async function current(): Promise<Service | null> {
  let connection: Connection | undefined;
  try {
    const raw: unknown = JSON.parse(await readFile(join(storage, 'connection.json'), 'utf8'));
    const data = discovery.safeParse(raw);
    if (!data.success)
      throw Error('Invalid service discovery file. Refusing to open a second writer.');
    connection = data.data;
    const options = {
      headers: { Authorization: 'Bearer ' + connection.token },
      signal: AbortSignal.timeout(1500),
    };
    const response = await fetch(connection.origin + '/api/app-status', options);
    if (response.ok) {
      const parsed = statusReport.safeParse(await response.json());
      if (!parsed.success) return {running:true,compatible:false};
      const status = parsed.data;
      if (status.protocol !== protocol || status.version !== version || status.runtimeRoot !== runtimeRoot)
        return { running:true, compatible:false };
      return {
        ...connection,
        ...status,
        compatible: true,
      };
    }
    if (response.status === 404) {
      const ping = await fetch(connection.origin + '/api/ping', {
        ...options,
        signal: AbortSignal.timeout(1000),
      });
      if (ping.ok) return { running: true, compatible: false };
    }
  } catch (error) {
    if (!connection && !hasCode(error,'ENOENT')) throw error;
  }
  // A busy/old service may not answer an HTTP probe. Never infer its death
  // solely from a timeout and open a second writer against the same store.
  if (connection && connection.pid > 0) {
    try { process.kill(connection.pid, 0); }
    catch (error) { if (hasCode(error,'ESRCH')) return null; throw error; }
    return { running: true, compatible: false };
  }
  return null;
}
function compatible(connection: Service | null) {
  if (connection && !connection.compatible)
    throw new Error(
      'Another Piko build is running. Finish its terminals, then choose Restart Service from the Piko menu. No active session was stopped.',
    );
  return connection;
}
async function acquireLock(lock: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lock);
      return true;
    } catch (error) {
      if (!hasCode(error,'EEXIST')) throw error;
      const info = await stat(lock).catch(() => null);
      if (attempt || !info || Date.now() - info.mtimeMs < 30000) return false;
      try {
        await rmdir(lock);
      } catch (error) {
        if (!hasCode(error,'ENOENT')) return false;
      }
    }
  }
  return false;
}
export async function start({ activate = false } = {}) {
  const existing = compatible(await current());
  if (existing) return existing;
  if (activate)
    await unlink(stoppedPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  else if (await stat(stoppedPath).catch(() => null))
    throw new Error('Piko is stopped. Run piko in Terminal.');
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const lock = join(storage, 'starting'),
    owner = await acquireLock(lock);
  try {
    if (owner) {
      // A second launcher may have completed while this one acquired the lock.
      const ready = compatible(await current());
      if (ready) return ready;
      const log = await open(join(storage, 'server.log'), 'a', 0o600);
      try {
        const child = spawn(
          process.execPath,
          [fileURLToPath(new URL('./main.ts', import.meta.url))],
          {
            detached: true,
            stdio: ['ignore', log.fd, log.fd],
            env: { ...process.env, PIKO_NEXT_STORAGE: storage },
          },
        );
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        child.unref();
      } finally {
        await log.close();
      }
    }
    for (let n = 0; n < 40; n++) {
      await wait(150);
      const ready = compatible(await current());
      if (ready) return ready;
    }
    throw new Error(
      'Piko service did not start. Check server.log in the Piko data folder or use Restart Service.',
    );
  } finally {
    if (owner) await rmdir(lock).catch(() => {});
  }
}
export async function stop(confirm: boolean) {
  if (confirm !== true) throw new Error('Confirm stopping Piko and all its live terminals first.');
  const connection = compatible(await current());
  if (connection?.activeTerminals) throw Error('Finish live terminals before stopping.');
  await mkdir(storage, { recursive: true, mode: 0o700 });
  // An open Chrome panel must not undo an explicit Quit by auto-starting us.
  await writeFile(stoppedPath, JSON.stringify({ stoppedAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  if (!connection) return { stopped: true };
  const response = await fetch(connection.origin + '/api/shutdown', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + connection.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok)
    throw new Error(
      'This running Piko build cannot stop itself here. Close its original launcher, then reopen Piko.',
    );
  for (let n = 0; n < 40; n++) {
    await wait(100);
    if (!(await current())) return { stopped: true };
  }
  throw new Error('Piko is still stopping. Wait a moment before restarting.');
}
