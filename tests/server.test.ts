import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import { createApp, sameToken } from '../server/main.ts';
import { displayTitle } from '../server/browser.ts';
import { size, paste } from '../server/sessions.ts';
import { launchArguments, cliEnvironment } from '../server/cli.ts';

class FakePTY extends EventEmitter {
  input: string[] = [];
  dimensions: { cols: number; rows: number }[] = [];
  killed = false;
  write(data: string) {
    this.input.push(data);
  }
  resize(cols: number, rows: number) {
    this.dimensions.push({ cols, rows });
  }
  onData(fn: (data: string) => void) {
    this.on('data', fn);
  }
  onExit(fn: (event: { exitCode: number }) => void) {
    this.on('exit', fn);
  }
  kill() {
    this.killed = true;
    this.emit('exit', { exitCode: 0 });
  }
}
test('closing a session and then shutting down kills its pending PTY only once', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-pending-close-'));
  const pty = new FakePTY();
  let kills = 0;
  pty.kill = () => { kills++; };
  const app = await createApp({ storage, spawnImpl: () => pty });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  const session = await app.sessions.create({ provider: 'claude', projectId: project.id });
  app.sessions.close(session.id);
  app.sessions.close(session.id);
  await app.close();
  assert.equal(kills, 1);
});
test('token comparison handles untrusted unicode lengths without throwing', () => {
  assert.equal(sameToken('å', 'a'), false);
  assert.equal(sameToken('secret', 'secret'), true);
  assert.equal(sameToken(null, 'x'), false);
});
test('both native providers receive only short bracketed-paste references, never auto-submit', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-short-paste-'));
  const ptys: FakePTY[] = [];
  const app = await createApp({
    storage,
    spawnImpl: () => {
      const pty = new FakePTY();
      ptys.push(pty);
      return pty;
    },
    createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
  });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  app.browser.call = async () => ({
    label: 'Synthetic screenshot',
    image: { mimeType: 'image/png', data: 'AA==' },
  });
  const insert = (id: string, selectionId: string) =>
    fetch(app.origin + '/api/selections/add', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, selectionId }),
    });
  let first;
  for (const provider of ['claude', 'codex'] as const) {
    const session = await app.sessions.create({ provider, projectId: project.id });
    const pty = ptys.at(-1);
    const selection = (await app.browser.capture(session.id, 'shot')).selection;
    assert.ok(pty && selection);
    assert.equal(selection.reference, '[SS:1]');
    assert.equal(pty.input.length, 0, 'capture itself sends no native input');
    assert.equal((await insert(session.id, selection.id)).status, 200);
    assert.deepEqual(pty.input, ['\x1b[200~ [SS:1] \x1b[201~']);
    assert.ok(!pty.input[0].includes(selection.id));
    assert.ok(!pty.input[0].includes('\r') && !pty.input[0].includes('\n'));
    if (first) {
      const rejected = await insert(session.id, first.id);
      assert.ok(rejected.status >= 400);
      assert.equal(pty.input.length, 1, 'foreign snapshot must not insert any text');
      const scoped = app.sessions.get(session.id).token;
      const response = await fetch(app.origin + '/rpc', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + scoped, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: session.id,
          method: 'get_selection',
          args: { id: first.id },
        }),
      });
      assert.ok(response.status >= 400, 'session-scoped MCP token cannot read foreign UUIDs');
    }
    first = selection;
  }
});
test('terminal input paste removes escape injection and dimensions are bounded', () => {
  assert.equal(paste('x\x1b[201~\x03y'), '\x1b[200~x[201~y\x1b[201~');
  assert.deepEqual(size(NaN, Infinity), { cols: 80, rows: 30 });
  assert.deepEqual(size(1, 999), { cols: 20, rows: 200 });
});
test('CLI launch keeps native configuration and scopes Piko MCP to the invocation', () => {
  for (const provider of ['claude', 'codex'] as const) {
    const args = launchArguments(provider, {
      id: 'test',
      mcpPath: '/safe/mcp.ts',
      projectPath: '/project',
    });
    assert.ok(args.join(' ').includes('piko_terminal'));
    assert.ok(!args.includes('--strict-mcp-config'));
    assert.ok(!args.includes('--safe-mode'));
    assert.ok(!args.includes('--settings'));
    // Inspect flags, not prose such as "never bypass dialogs" in Piko skills.
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.includes('bypassPermissions'));
    assert.ok(!args.includes('--print'));
  }
  const env = cliEnvironment();
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, '1');
});
test('PTY survives panel disconnection; reconnect replays screen; interrupt is not exit', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-test-'));
  const pty = new FakePTY();
  const app = await createApp({ storage, spawnImpl: () => pty });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  const session = await app.sessions.create({
    provider: 'claude',
    projectId: project.id,
    cols: 80,
    rows: 30,
  });
  const frame = z.object({ status: z.string().optional(), data: z.string().optional() });
  const messages: z.infer<typeof frame>[] = [];
  const connect = async () => {
    const ws = new WebSocket(app.origin.replace('http:', 'ws:') + '/terminal?token=' + app.token, {
      origin: app.origin,
    });
    ws.on('message', (data) => messages.push(frame.parse(JSON.parse(data.toString()))));
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'attach', id: session.id, cols: 80, rows: 30 }));
    await waitFor(() => messages.some((m) => m.status === 'live'));
    return ws;
  };
  let ws = await connect();
  pty.emit('data', 'hello native terminal');
  await waitFor(() => messages.some((m) => m.data?.includes('hello native')));
  ws.close();
  await once(ws, 'close');
  assert.equal(pty.killed, false);
  pty.emit('data', '\r\nStill running');
  messages.length = 0;
  ws = await connect();
  assert.ok(messages.some((m) => m.data?.includes('Still running')));
  const activity = app.sessions.get(session.id).activity;
  activity.path = null; // Fake PTY has no native transcript; feed its lifecycle explicitly below.
  assert.equal(
    await app.sessions.interrupt(session.id, activity.state.activityId),
    false,
    'idle native process must not be interrupted',
  );
  activity.consume({
    type: 'user',
    sessionId: session.nativeSessionId,
    uuid: randomUUID(),
    message: { content: 'Synthetic question' },
  });
  const activityId = activity.state.activityId;
  assert.equal(
    await app.sessions.interrupt(session.id, activityId - 1),
    false,
    'stale response id is ignored',
  );
  assert.equal(await app.sessions.interrupt(session.id, activityId), true);
  assert.equal(pty.input.at(-1), '\x1b');
  assert.equal(pty.killed, false);
  const count = pty.input.length;
  assert.equal(await app.sessions.interrupt(session.id, activityId), false);
  assert.equal(pty.input.length, count, 'duplicate Stop never sends another key');
  app.sessions.command(session.id, 'model');
  const command = pty.input.at(-1);
  assert.ok(command);
  assert.ok(command.includes('/model'));
  assert.ok(!command.includes('\r'));
  app.sessions.close(session.id);
  assert.equal(pty.killed, true);
  ws.close();
});
test('HTTP and WebSocket require correct host, token and origin; MCP session cannot use UI API', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-auth-'));
  const app = await createApp({
    storage,
    spawnImpl: () => new FakePTY(),
    createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
  });
  t.after(() => app.close());
  assert.equal((await fetch(app.origin + '/api/ping')).status, 403);
  assert.equal(
    (
      await fetch(app.origin + '/api/ping', {
        headers: { Authorization: 'Bearer ' + app.token, Origin: 'https://evil.test' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(app.origin + '/api/ping', { headers: { Authorization: 'Bearer ' + app.token } }))
      .status,
    200,
  );
  const project = await app.store.addProject(storage),
    s = await app.sessions.create({ provider: 'codex', projectId: project.id });
  const scoped = app.sessions.get(s.id).token;
  assert.equal(
    (await fetch(app.origin + '/api/bootstrap', { headers: { Authorization: 'Bearer ' + scoped } }))
      .status,
    403,
  );
  const resp = await fetch(app.origin + '/rpc', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + scoped, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: s.id, method: 'get_status' }),
  });
  assert.deepEqual(await resp.json(), { connected: false, tab: null });
  const ws = new WebSocket(app.origin.replace('http:', 'ws:') + '/terminal?token=' + app.token, {
    origin: 'https://evil.test',
  });
  await once(ws, 'error');
});
test('Stop HTTP rechecks native completion, emits activity once and ignores idle/double/stale clicks', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-stop-test-')),
    path = join(storage, 'owned.jsonl');
  await writeFile(path, '');
  const pty = new FakePTY();
  const history = { activityPath: async () => path, describe: async () => ({ canResume: false }) };
  const app = await createApp({ storage, history, spawnImpl: () => pty });
  t.after(() => app.close());
  const project = await app.store.addProject(storage),
    session = await app.sessions.create({ provider: 'claude', projectId: project.id });
  const s = app.sessions.get(session.id),
    changes: ({ id: string } & typeof s.activity.state)[] = [];
  app.sessions.on('activity', (id, state) => changes.push({ id, ...state }));
  const record = async (r: Record<string, unknown>) =>
    appendFile(path, JSON.stringify({ sessionId: session.nativeSessionId, ...r }) + '\n');
  const start = async () => {
    await record({ type: 'user', uuid: randomUUID(), message: { content: 'Synthetic question' } });
    await s.activity.poll();
    return s.activity.state.activityId;
  };
  const stop = async (activityId: number) =>
    (
      await fetch(app.origin + '/api/sessions/interrupt', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: s.id, activityId }),
      })
    ).json();
  assert.deepEqual(await stop(1), { ok: true, interrupted: false });
  assert.equal(pty.input.length, 0);
  const old = await start();
  assert.equal(changes.at(-1)?.canInterrupt, true);
  await record({ type: 'system', subtype: 'turn_duration' }); // completion not yet polled by timer/UI
  assert.equal((await stop(old)).interrupted, false);
  assert.equal(pty.input.length, 0);
  const current = await start();
  assert.equal((await stop(old)).interrupted, false);
  const both = await Promise.all([stop(current), stop(current)]);
  assert.equal(both.filter((r) => r.interrupted).length, 1);
  assert.deepEqual(pty.input, ['\x1b']);
  assert.equal(pty.killed, false);
  const next = await start();
  app.sessions.input(s.id, '\x1b[B');
  assert.equal(s.activity.state.canInterrupt, true, 'arrow is not Escape');
  app.sessions.input(s.id, '\x1b');
  assert.equal(s.activity.state.canInterrupt, false);
  assert.equal((await stop(next)).interrupted, false);
  await start();
  const snapshot: { status: string; canInterrupt: boolean }[] = [];
  await app.sessions.snapshot(s.id, (_data, status, activity) =>
    snapshot.push({ status, ...activity }),
  );
  assert.equal(snapshot[0].canInterrupt, true);
  app.sessions.close(s.id);
  assert.equal(s.activity.state.canInterrupt, false);
  assert.equal((await stop(s.activity.state.activityId)).interrupted, false);
});
test('local API never serves the panel or its assets', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-mascot-test-'));
  const app = await createApp({ storage, spawnImpl: () => new FakePTY() });
  t.after(() => app.close());
  for (const path of ['/', '/index.html', '/piko-mascot.svg']) {
    assert.equal((await fetch(app.origin + path)).status, 403);
    const response = await fetch(app.origin + path, {headers:{Authorization:'Bearer ' + app.token}});
    assert.equal(response.status, 404);
  }
});
test('selection snapshots are immutable and inaccessible from another session', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-selection-'));
  const app = await createApp({ storage, spawnImpl: () => new FakePTY() });
  t.after(() => app.close());
  const project = await app.store.addProject(storage),
    a = await app.sessions.create({ provider: 'claude', projectId: project.id }),
    b = await app.sessions.create({ provider: 'claude', projectId: project.id });
  app.browser.call = async () => ({
    element: { tag: 'button', text: 'Save' },
    url: 'https://example.test',
  });
  const { selection } = await app.browser.capture(a.id, 'pick');
  assert.ok(selection);
  const original = JSON.stringify(selection);
  app.browser.call = async () => ({ element: { tag: 'div', text: 'Different' } });
  await app.browser.capture(a.id, 'pick');
  assert.equal(JSON.stringify(await app.browser.selection(a.id, selection.id)), original);
  await assert.rejects(() => app.browser.selection(b.id, selection.id));
  await assert.rejects(() => app.browser.selection(a.id, '../../other'));
});
test('five detached minutes release an unused PTY but preserve a typed draft', async t => {
  const storage = await mkdtemp(join(tmpdir(),'piko-idle-'));
  const ptys: FakePTY[] = [];
  const app = await createApp({storage, spawnImpl: () => {
    const pty = new FakePTY(); ptys.push(pty); return pty;
  }});
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  t.mock.timers.enable({apis:['setTimeout']});
  await app.sessions.create({provider:'claude',projectId:project.id});
  const draft = await app.sessions.create({provider:'claude',projectId:project.id});
  const detach = app.sessions.get(draft.id).idle.attach();
  app.sessions.input(draft.id,'not sent');
  detach();
  t.mock.timers.tick(299999);
  assert.ok(ptys.every(p => !p.killed));
  t.mock.timers.tick(1);
  const deadline = performance.now()+2000;
  while (!ptys[0].killed && performance.now()<deadline) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(ptys[0].killed,true);
  await app.sessions.get(draft.id).activity.poll();
  assert.equal(ptys[1].killed,false);
});

test('browser restart invalidates reused tab ids; explicit reconnect keeps the PTY and its draft', async t => {
  const storage = await mkdtemp(join(tmpdir(),'piko-relink-')), pty = new FakePTY();
  const app = await createApp({storage,spawnImpl:()=>pty});
  t.after(()=>app.close());
  const project = await app.store.addProject(storage);
  const peer = new EventEmitter();
  Object.assign(peer,{readyState:1,close(){}});
  app.browser.attach(peer as unknown as import('ws').WebSocket);
  const report = (epoch:string) => peer.emit('message',JSON.stringify({type:'tabs',epoch,tabs:[
    {id:42,url:'https://shop.test/product',boundOrigin:'https://shop.test'},
  ]}));
  report(randomUUID());
  const s = await app.sessions.create({provider:'claude',projectId:project.id,tabId:42});
  app.sessions.input(s.id,'unsent draft');
  const live = app.sessions.get(s.id), leave=live.idle.attach();
  report(randomUUID());
  assert.notEqual(live.tabId,42);
  const reconnect = (startedAt = s.startedAt) => fetch(app.origin+'/api/sessions/reconnect',{method:'POST',
    headers:{Authorization:'Bearer '+app.token,'Content-Type':'application/json'},
    body:JSON.stringify({id:s.id,tabId:42,startedAt})});
  assert.equal((await reconnect()).status,400);
  leave();
  assert.equal((await reconnect('stale')).status,400);
  assert.equal((await reconnect()).status,200);
  assert.equal(live.tabId,42);
  assert.equal(app.sessions.get(s.id),live);
  assert.deepEqual(pty.input,['unsent draft']);
  assert.equal(pty.killed,false);
});

test('a panel cannot silently attach to or inspect another tab’s terminal', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-tab-'));
  const app = await createApp({ storage, spawnImpl: () => new FakePTY() });
  t.after(() => app.close());
  const project = await app.store.addProject(storage),
    s = await app.sessions.create({ provider: 'claude', projectId: project.id, tabId: 42 });
  const ws = new WebSocket(app.origin.replace('http:', 'ws:') + '/terminal?token=' + app.token, {
    origin: app.origin,
  });
  await once(ws, 'open');
  const message = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'attach', id: s.id, tabId: 99, cols: 80, rows: 30 }));
  const reply = JSON.parse((await message)[0]);
  assert.equal(reply.type, 'error');
  assert.match(reply.message, /another Chrome tab/);
  assert.equal(reply.code, 'other-tab', 'the panel can explain the binding');
  const response = await fetch(app.origin + '/api/browser', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: s.id, tabId: 99, action: 'refresh' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /another Chrome tab/);
  ws.close();
});
test('the browser preflight reports this session’s own binding and never a URL', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-context-'));
  const app = await createApp({ storage, spawnImpl: () => new FakePTY() });
  t.after(() => app.close());
  const project = await app.store.addProject(storage),
    bound = await app.sessions.create({ provider: 'claude', projectId: project.id, tabId: 42 }),
    loose = await app.sessions.create({ provider: 'claude', projectId: project.id });
  const sent: unknown[] = [];
  app.browser.peer = { readyState: 1, send: (m) => sent.push(m), close() {} };
  const secret = 'https://shop.test/checkout?token=s3cr3t#frag';
  app.browser.tabs = new Map([
    [42, { id: 42, title: 'Checkout · Shop', url: secret }],
    [99, { id: 99, title: 'Newest tab', url: 'https://other.test/' }],
  ]);
  const context = async (sessionId: string, tabId: number) => {
    const response = await fetch(app.origin + '/api/browser/context', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, tabId }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /s3cr3t|frag|shop\.test|other\.test/, 'no URL, query or hash');
    return JSON.parse(text);
  };
  assert.deepEqual(await context(bound.id, 42), { ready: true, state: 'ready', pickerCancel: true });
  const other = await context(bound.id, 99);
  assert.equal(other.ready, false);
  assert.equal(other.state, 'other-tab');
  assert.equal(other.title, 'Checkout · Shop', 'the session’s own tab, not the latest one');
  assert.match(other.message, /linked to a different Chrome tab\. Return to that tab/);
  // The extension's boundOrigin: another path on the same site stays ready, another site does
  // not, and a local file is compared by its full URL, as the extension does.
  const own = app.browser.tabs.get(42);
  assert.ok(own);
  own.boundOrigin = 'https://shop.test';
  assert.deepEqual(await context(bound.id, 42), { ready: true, state: 'ready', pickerCancel: true });
  own.url = 'https://other.test/landing?token=s3cr3t';
  const moved = await context(bound.id, 42);
  assert.equal(moved.ready, false);
  assert.equal(moved.state, 'page-changed');
  assert.match(moved.message, /different site.*click the Piko icon in the Chrome toolbar here/);
  assert.equal(own.boundOrigin, 'https://shop.test', 'never rebinds');
  Object.assign(own, { boundOrigin: 'file:///tmp/a.html', url: 'file:///tmp/a.html' });
  assert.equal((await context(bound.id, 42)).state, 'ready');
  own.url = 'file:///tmp/b.html';
  assert.equal((await context(bound.id, 42)).state, 'page-changed');
  own.url = 'chrome://newtab/';
  assert.equal((await context(bound.id, 42)).state, 'unsupported', 'unsupported comes first');
  delete own.boundOrigin;
  own.url = secret;
  own.title = secret;
  assert.equal((await context(bound.id, 99)).title, undefined, 'a URL-like title is withheld');
  own.url = 'chrome://newtab/';
  assert.equal((await context(bound.id, 42)).state, 'unsupported');
  own.url = 'about:blank';
  assert.equal((await context(bound.id, 42)).state, 'unsupported');
  app.browser.tabs.delete(42);
  assert.equal((await context(bound.id, 42)).state, 'disconnected');
  const closed = await context(bound.id, 99);
  assert.equal(closed.state, 'other-tab');
  assert.equal(closed.title, undefined);
  assert.match(closed.message, /no longer connected/);
  assert.equal((await context(loose.id, 99)).state, 'unbound');
  assert.deepEqual(sent, [], 'the preflight never calls the extension');
  // The real action still enforces the tab on its own.
  const response = await fetch(app.origin + '/api/browser', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: bound.id, tabId: 99, action: 'shot' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /another Chrome tab/);
  const anonymous = await fetch(app.origin + '/api/browser/context', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: bound.id, tabId: 42 }),
  });
  assert.equal(anonymous.status, 403, 'the preflight needs the panel token');
  app.browser.peer = null;
});

test('tab titles shown to another panel are bounded plain text without URL parts', () => {
  assert.equal(
    displayTitle({ title: '  Shop\n\u0007 Home  ', url: 'https://a.test/' }),
    'Shop Home',
  );
  assert.equal(
    displayTitle({ title: 'https://a.test/x?token=1', url: 'https://a.test/x?token=1' }),
    null,
  );
  assert.equal(displayTitle({ title: 'a.test/x?token=1', url: 'https://a.test/x?token=1' }), null);
  assert.equal(displayTitle({ title: 'Reset token=abc', url: 'https://a.test/?token=abc' }), null);
  assert.equal(displayTitle({ title: 'Docs', url: 'https://a.test/#section' }), 'Docs');
  assert.equal(displayTitle({ title: 'x', url: 'https://a.test/#x' }), 'x', 'tiny parts kept');
  assert.equal(displayTitle({ title: 'id=12345', url: 'https://a.test/?a=1&id=12345' }), null);
  assert.equal(displayTitle({ title: '', url: 'https://a.test/' }), null);
  const long = displayTitle({ title: 'T'.repeat(200), url: '' });
  assert.ok(long);
  assert.equal(long.length, 80);
  assert.ok(long.endsWith('…'));
});
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Condition timed out');
}

test('menu status is live and shutdown requires master authorization and explicit confirmation', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-menu-status-'));
  const pty = new FakePTY();
  let shutdown = false;
  const app = await createApp({
    storage,
    spawnImpl: () => pty,
    onShutdown: () => {
      shutdown = true;
    },
  });
  t.after(() => app.close());
  const headers = { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' };
  assert.equal((await fetch(app.origin + '/api/app-status')).status, 403);
  let status = await (await fetch(app.origin + '/api/app-status', { headers })).json();
  assert.equal(status.running, true);
  assert.equal(status.browserConnected, false);
  assert.equal(status.activeTerminals, 0);
  const project = await app.store.addProject(storage),
    session = await app.sessions.create({ provider: 'claude', projectId: project.id });
  status = await (await fetch(app.origin + '/api/app-status', { headers })).json();
  assert.equal(status.activeTerminals, 1);
  assert.equal(status.localServers, 0);
  const scoped = { ...headers, Authorization: 'Bearer ' + app.sessions.get(session.id).token };
  assert.equal(
    (
      await fetch(app.origin + '/api/shutdown', {
        method: 'POST',
        headers: scoped,
        body: '{"confirm":true}',
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(app.origin + '/api/shutdown', { method: 'POST', headers, body: '{}' })).status,
    400,
  );
  assert.equal(pty.killed, false);
  const stop = () => fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers,
    body: '{"confirm":true}',
  });
  assert.equal((await stop()).status, 409);
  assert.equal(pty.killed, false);
  app.sessions.close(session.id);
  const stopped = await stop();
  assert.equal(stopped.status, 200);
  await stopped.json();
  await waitFor(() => shutdown);
  assert.equal(pty.killed, true);
});
