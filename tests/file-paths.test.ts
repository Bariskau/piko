import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { FileDrags, validatePaths } from '../server/file-paths.ts';
import { createApp } from '../server/main.ts';
import { paste } from '../server/sessions.ts';

type DragMode = Parameters<FileDrags['read']>[0];
type DragSnapshot = Awaited<ReturnType<FileDrags['read']>>;

async function fixture(t?: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'piko-drag-test-'));
  t?.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'örnek folder'),
    file = join(root, 'file "quote".txt');
  await mkdir(folder);
  await writeFile(file, 'untouched');
  return { root, folder, file };
}
test('native drag transfers original file and directory paths without touching contents', async (t) => {
  const { folder, file } = await fixture(t),
    reads: DragMode[] = [];
  const drag = new FileDrags({
    read: async (mode) => {
      reads.push(mode);
      return { mouseDown: true, changeCount: 10, paths: [folder, file] };
    },
  });
  const ticket = await drag.prepare('session', 7);
  assert.deepEqual(Object.keys(ticket), ['dragToken']);
  const items = await validatePaths([folder, file]);
  const paths = await drag.consume(
    'session',
    7,
    ticket.dragToken,
    items.map(({ name, kind }) => ({ name, kind })),
  );
  assert.deepEqual(paths, [folder, file]);
  assert.equal(await readFile(file, 'utf8'), 'untouched');
  assert.deepEqual(reads, ['capture', 'status']);
  await assert.rejects(() => drag.consume('session', 7, ticket.dragToken, items), /expired/);
});
test('directory path validation supports symlinks and rejects control characters and nonabsolute paths', async (t) => {
  const { root, folder } = await fixture(t),
    link = join(root, 'folder-link');
  await symlink(folder, link);
  assert.equal((await validatePaths([link]))[0].path, link);
  assert.equal((await validatePaths([link]))[0].kind, 'directory');
  for (const path of ['relative', '/tmp/hello\nworld', '/tmp/a\x1b'])
    await assert.rejects(() => validatePaths([path]), /Invalid/);
  await assert.rejects(() => validatePaths(Array(21).fill(folder)), /20/);
});
test('native drag fails closed for no mouse gesture, mismatch, new drag, timeout, cross-session and tab', async (t) => {
  const { folder } = await fixture(t);
  let clock = 100,
    count = 1,
    mouse = true;
  const drag = new FileDrags({
    now: () => clock,
    read: async () => ({ mouseDown: mouse, changeCount: count, paths: [folder] }),
  });
  const items = (await validatePaths([folder])).map(({ name, kind }) => ({ name, kind }));
  mouse = false;
  await assert.rejects(() => drag.prepare('a', 1), /unavailable/);
  mouse = true;
  let { dragToken } = await drag.prepare('a', 1);
  await assert.rejects(() => drag.consume('b', 1, dragToken, items), /another terminal/);
  await assert.rejects(() => drag.consume('a', 2, dragToken, items), /another terminal/);
  await assert.rejects(
    () => drag.consume('a', 1, dragToken, [{ name: items[0].name, kind: 'file' }]),
    /not match/,
  );
  ({ dragToken } = await drag.prepare('a', 1));
  count++;
  await assert.rejects(() => drag.consume('a', 1, dragToken, items), /changed/);
  ({ dragToken } = await drag.prepare('a', 1));
  clock += 60001;
  await assert.rejects(() => drag.consume('a', 1, dragToken, items), /expired/);
  ({ dragToken } = await drag.prepare('a', 1));
  await drag.prepare('a', 1);
  await assert.rejects(() => drag.consume('a', 1, dragToken, items), /expired/);
});
test('the latest drag wins even if an older capture finishes late', async (t) => {
  const { folder } = await fixture(t);
  const firstCapture: { resolve?: (value: DragSnapshot) => void } = {};
  let call = 0;
  const snapshot: DragSnapshot = { mouseDown: true, changeCount: 1, paths: [folder] };
  const drag = new FileDrags({
    read: async () =>
      ++call === 1
        ? new Promise<DragSnapshot>((r) => {
            firstCapture.resolve = r;
          })
        : snapshot,
  });
  const older = drag.prepare('a', 7);
  const rejected = assert.rejects(older, /newer drag/);
  const current = await drag.prepare('a', 7);
  if (!firstCapture.resolve) throw new Error('The first capture never started');
  firstCapture.resolve(snapshot);
  await rejected;
  assert.equal(drag.pending.has(current.dragToken), true);
});
test('a resumed terminal cannot reuse a drag from its previous process', async (t) => {
  const { folder } = await fixture(t);
  const drag = new FileDrags({
    read: async () => ({ mouseDown: true, changeCount: 1, paths: [folder] }),
  });
  const { dragToken } = await drag.prepare('same-history-id', 1, 'old-process');
  const items = await validatePaths([folder]);
  await assert.rejects(
    () => drag.consume('same-history-id', 1, dragToken, items, 'new-process'),
    /another terminal/,
  );
});
class PTY extends EventEmitter {
  input: string[] = [];
  write(value: string) {
    this.input.push(value);
  }
  resize() {}
  onData(fn: (data: string) => void) {
    this.on('data', fn);
  }
  onExit(fn: (event: { exitCode: number; signal?: number }) => void) {
    this.on('exit', fn);
  }
  kill() {
    this.emit('exit', { exitCode: 0 });
  }
}
// Records every spawned fake terminal; the tests assert on the most recent one.
function terminals() {
  const spawned: PTY[] = [];
  return {
    spawn: () => {
      const pty = new PTY();
      spawned.push(pty);
      return pty;
    },
    latest: () => {
      const pty = spawned.at(-1);
      if (!pty) throw new Error('No terminal was spawned');
      return pty;
    },
  };
}
test('HTTP folder paths require UI authorization, original tab and live terminal; picker accepts folders; no Enter', async (t) => {
  const { root, folder, file } = await fixture();
  const ptys = terminals();
  let nativeCalls = 0;
  const app = await createApp({
    storage: join(root, 'state'),
    spawnImpl: ptys.spawn,
    nativeDragReader: async () => {
      nativeCalls++;
      return { mouseDown: true, changeCount: 4, paths: [folder, file] };
    },
    pickImpl: async () => [folder, file],
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = await app.store.addProject(root),
    session = await app.sessions.create({ provider: 'claude', projectId: project.id, tabId: 7 });
  const post = (path: string, data: unknown, token = app.token) =>
    fetch(app.origin + '/api/files/' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const base = { id: session.id, tabId: 7 };
  assert.equal((await post('drag-start', base, 'wrong')).status, 403);
  assert.equal((await post('drag-start', base, app.sessions.get(session.id).token)).status, 403);
  assert.equal((await post('drag-start', { ...base, tabId: 8 })).status, 400);
  assert.equal(nativeCalls, 0);
  const ticket = await (await post('drag-start', base)).json();
  const items = (await validatePaths([folder, file])).map(({ name, kind }) => ({ name, kind }));
  const response = await post('drop-paths', { ...base, ...ticket, items });
  assert.equal(response.status, 200);
  const expected = paste([folder, file].map((path) => JSON.stringify(path)).join(' ') + ' ');
  const pty = ptys.latest();
  assert.deepEqual(pty.input, [expected]);
  assert.ok(!expected.includes('\r') && !expected.includes('\n'));
  assert.equal((await post('drop-paths', { ...base, ...ticket, items })).status, 400);
  assert.equal(pty.input.length, 1);
  assert.equal((await post('pick', base)).status, 200);
  assert.equal(pty.input.at(-1), expected);
  app.sessions.close(session.id);
  assert.equal((await post('drag-start', base)).status, 400);
});
test('picker validation is atomic when a selected path no longer exists', async (t) => {
  const { root, folder } = await fixture();
  const ptys = terminals();
  const app = await createApp({
    storage: join(root, 'state'),
    spawnImpl: ptys.spawn,
    pickImpl: async () => [folder, join(root, 'missing')],
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = await app.store.addProject(root),
    session = await app.sessions.create({ provider: 'claude', projectId: project.id });
  const response = await fetch(app.origin + '/api/files/pick', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: session.id }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(ptys.latest().input, []);
});
