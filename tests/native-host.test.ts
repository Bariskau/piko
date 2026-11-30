import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createApp } from '../server/main.ts';

const host = fileURLToPath(new URL('../server/native-host.ts', import.meta.url));
const execute = promisify(execFile);
// The framed reply is external JSON: check the fields these tests read before trusting them.
const hostReply = z.looseObject({
  origin: z.string().optional(),
  token: z.string().optional(),
  pid: z.number().optional(),
  error: z.string().optional(),
  compatible: z.boolean().optional(),
});
type HostReply = z.output<typeof hostReply>;
function request(storage: string, message: { type: string } = { type: 'connect' }) {
  return new Promise<HostReply>((resolve, reject) => {
    const child = spawn(process.execPath, [host], {
      env: { ...process.env, PIKO_NEXT_STORAGE: storage },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Native host timed out'));
    }, 12000);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, stderr);
        const raw = Buffer.concat(chunks);
        assert.ok(raw.length >= 4);
        assert.equal(raw.readUInt32LE(0), raw.length - 4);
        resolve(hostReply.parse(JSON.parse(raw.subarray(4).toString('utf8'))));
      } catch (error) {
        reject(error);
      }
    });
    const payload = Buffer.from(JSON.stringify(message)),
      header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    // Native messaging frames can be split arbitrarily by the pipe.
    child.stdin.write(header.subarray(0, 2));
    child.stdin.write(Buffer.concat([header.subarray(2), payload]));
  });
}
test('native host returns one framed connection to the existing local server', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-next-native-')),
    app = await createApp({ storage });
  t.after(() => app.close());
  const connected = await request(storage);
  assert.equal(connected.origin, app.origin);
  assert.equal(connected.token, app.token);
  assert.equal(connected.pid, process.pid);
  assert.match((await request(storage, { type: 'unknown' })).error ?? '', /Unknown native request/);
});
test('offline retry does not start a writer; concurrent CLI starts share one service', async (t) => {
  const storage = await mkdtemp(join(tmpdir(),'piko-cli-host-'));
  const env = {...process.env,PIKO_NEXT_STORAGE:storage};
  const cli = fileURLToPath(new URL('../cli/piko.ts', import.meta.url));
  const run = (...args: string[]) => execute(process.execPath,[cli,...args],{env,timeout:15000});
  assert.match((await request(storage)).error ?? '',/piko/i);
  assert.match((await run('status')).stdout,/stopped/);
  t.after(() => run('stop'));
  await Promise.all([run('start'),run('start')]);
  const first = await request(storage);
  assert.ok(first.compatible);
  await run('start');
  assert.equal((await request(storage)).pid, first.pid);
  await run('stop');
  assert.match((await request(storage)).error ?? '',/piko/i);
});
