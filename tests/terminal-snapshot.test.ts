import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter, once } from 'node:events';
import headless from '@xterm/headless';
import serializer from '@xterm/addon-serialize';
import WebSocket from 'ws';
import { createApp } from '../server/main.ts';
import { ScreenSnapshot } from '../server/terminal-snapshot.ts';
import type { Terminal } from '@xterm/headless';

// The PTY surface server/sessions.ts drives (its `Pty`), over an EventEmitter the test feeds.
class FakePTY extends EventEmitter {
  input: string[] = [];
  write(data: string) {
    this.input.push(data);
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
// The `/terminal` socket messages these tests read.
interface SocketMessage {
  type?: string;
  status?: string;
  data?: string;
}

const ESC = '\x1b';
const terminal = () => new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
const write = (term: Terminal, data: string) =>
  new Promise<void>((resolve) => term.write(data, resolve));
// DECRQM on a test-owned terminal: 1 set, 2 reset.
async function mode(term: Terminal, number: number) {
  let reply = '';
  const listener = term.onData((data) => (reply += data));
  await write(term, `${ESC}[?${number}$p`);
  listener.dispose();
  const match = reply.match(new RegExp(`^\\x1b\\[\\?${number};(\\d)\\$y$`));
  assert.ok(match, `DECRQM ${number} reply ${JSON.stringify(reply)}`);
  return Number(match[1]);
}
const mouse = async (term: Terminal) => ({
  tracking: term.modes.mouseTrackingMode,
  sgr: await mode(term, 1006),
  pixels: await mode(term, 1016),
});
// Feeds the same chunks to a tracked screen and a plain reference terminal.
async function feed(chunks: string[]) {
  const screen = terminal(),
    snapshot = new ScreenSnapshot(screen),
    reference = terminal(),
    plain = new serializer.SerializeAddon(),
    replies: string[] = [],
    expected: string[] = [];
  reference.loadAddon(plain);
  screen.onData((data) => replies.push(data));
  reference.onData((data) => expected.push(data));
  for (const chunk of chunks) {
    await write(screen, chunk);
    await write(reference, chunk);
  }
  // Only the fed bytes' own queries are answered, exactly as without tracking.
  assert.deepEqual(replies, expected, 'tracking adds no screen replies');
  return { screen, snapshot, reference, plain };
}
async function replay(data: string) {
  const term = terminal();
  await write(term, data);
  return term;
}

test('stock serializer drops SGR mouse encoding (regression baseline)', async () => {
  const { reference, plain } = await feed([`${ESC}[?1049h${ESC}[?1002h${ESC}[?1006h`]);
  assert.equal(await mode(reference, 1006), 1);
  const replayed = await replay(plain.serialize());
  assert.equal(replayed.modes.mouseTrackingMode, 'drag');
  assert.equal(await mode(replayed, 1006), 2);
});

test('snapshot restores SGR and SGR-pixel encodings with the exact current semantics', async () => {
  const cases: Array<[string[], { sgr: number; pixels: number }, string]> = [
    [[`${ESC}[?1049h${ESC}[?1002h${ESC}[?1006h`], { sgr: 1, pixels: 2 }, `${ESC}[?1006h`],
    [[`${ESC}[?1003;1016h`], { sgr: 2, pixels: 1 }, `${ESC}[?1016h`],
    // Both requested: xterm keeps only the last encoding set.
    [[`${ESC}[?1000;1006;1016h`], { sgr: 2, pixels: 1 }, `${ESC}[?1016h`],
    [[`${ESC}[?1016;1006h`], { sgr: 1, pixels: 2 }, `${ESC}[?1006h`],
    [[`${ESC}[?1006h`, `${ESC}[?1016h`], { sgr: 2, pixels: 1 }, `${ESC}[?1016h`],
    // Resetting either encoding returns to the legacy one.
    [[`${ESC}[?1002;1006h`, `${ESC}[?1016l`], { sgr: 2, pixels: 2 }, ''],
    [[`${ESC}[?1016h`, `${ESC}[?1006l`], { sgr: 2, pixels: 2 }, ''],
    [[`${ESC}[?1006;1002h`, `${ESC}[?1006l${ESC}[?1006h`], { sgr: 1, pixels: 2 }, `${ESC}[?1006h`],
    // RIS resets everything, including mouse tracking.
    [[`${ESC}[?1002;1006h`, `${ESC}c`], { sgr: 2, pixels: 2 }, ''],
    [[`${ESC}c${ESC}[?1000;1016h`], { sgr: 2, pixels: 1 }, `${ESC}[?1016h`],
    // A subparameter still selects the top-level mode, as in xterm.
    [[`${ESC}[?1006:1h`], { sgr: 1, pixels: 2 }, `${ESC}[?1006h`],
    // Not mode changes: other intermediates, prefixes, queries and ESC variants.
    [[`${ESC}[1006h${ESC}[?1006$p${ESC}[?1016$h${ESC}(c`], { sgr: 2, pixels: 2 }, ''],
    // Bytes inside an OSC title are not commands.
    [[`${ESC}]0;[?1006h\x07`], { sgr: 2, pixels: 2 }, ''],
  ];
  for (const [chunks, expected, suffix] of cases) {
    const label = JSON.stringify(chunks);
    const { snapshot, reference, plain } = await feed(chunks);
    const actual = await mouse(reference);
    assert.deepEqual({ sgr: actual.sgr, pixels: actual.pixels }, expected, label);
    const data = snapshot.serialize({ scrollback: 5000 });
    assert.equal(data, plain.serialize({ scrollback: 5000 }) + suffix, label);
    assert.deepEqual(await mouse(await replay(data)), actual, label);
    assert.equal(
      snapshot.serialize({ excludeModes: true }),
      plain.serialize({ excludeModes: true }),
    );
  }
});

test('encoding tracking follows the parser across arbitrary chunk boundaries', async () => {
  const tokens = [
    `${ESC}[?1006h`,
    `${ESC}[?1016h`,
    `${ESC}[?1006l`,
    `${ESC}[?1016l`,
    `${ESC}[?1002;1006h`,
    `${ESC}[?1016;1003h`,
    `${ESC}[?1000l`,
    `${ESC}[?1049h`,
    `${ESC}[?1049l`,
    `${ESC}[?2004h`,
    `${ESC}c`,
    `${ESC}]0;${ESC}[?1006h\x07`,
    `${ESC}[31mtext${ESC}[0m\r\n`,
  ];
  let seed = 1234567;
  const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n) | 0;
  for (let round = 0; round < 30; round++) {
    let stream = '';
    for (let i = 0; i < 8; i++) stream += tokens[random(tokens.length)];
    const chunks: string[] = [];
    for (let i = 0; i < stream.length;) {
      const n = 1 + random(5);
      chunks.push(stream.slice(i, i + n));
      i += n;
    }
    const { screen, snapshot, reference, plain } = await feed(chunks);
    const data = snapshot.serialize({ scrollback: 5000 });
    const replayed = await replay(data);
    assert.deepEqual(await mouse(replayed), await mouse(reference), JSON.stringify(stream));
    assert.ok(data.startsWith(plain.serialize({ scrollback: 5000 })), 'body is unchanged');
    assert.equal(replayed.buffer.active.type, screen.buffer.active.type);
    assert.equal(replayed.modes.bracketedPasteMode, screen.modes.bracketedPasteMode);
  }
});

test('snapshot keeps the active screen, its text and every other serialized mode', async () => {
  const { screen, snapshot, plain } = await feed([
    'normal line\r\n',
    `${ESC}[?1049h${ESC}[?1;2004;1004h${ESC}[?100`,
    `2;10`,
    `06h${ESC}[2;3Halt screen`,
  ]);
  const data = snapshot.serialize({ scrollback: 5000 });
  assert.equal(data, plain.serialize({ scrollback: 5000 }) + `${ESC}[?1006h`);
  const replayed = await replay(data);
  assert.equal(replayed.buffer.active.type, 'alternate');
  assert.equal(replayed.buffer.active.getLine(1)?.translateToString(true), '  alt screen');
  assert.equal(replayed.buffer.normal.getLine(0)?.translateToString(true), 'normal line');
  assert.deepEqual(replayed.modes, screen.modes);
  assert.equal(await mode(replayed, 1006), 1);
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Condition timed out');
}

test('reconnect and session switch replay each session encoding, keeping snapshot/live order', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-snapshot-'));
  const ptys: FakePTY[] = [];
  const app = await createApp({
    storage,
    spawnImpl: () => {
      const pty = new FakePTY();
      ptys.push(pty);
      return pty;
    },
  });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  const open = () =>
    app.sessions.create({ provider: 'claude', projectId: project.id, cols: 80, rows: 24 });
  const first = await open(),
    firstPty = ptys.at(-1);
  const second = await open(),
    secondPty = ptys.at(-1);
  assert.ok(firstPty && secondPty, 'each session spawned its own PTY');
  const connect = async (id: string) => {
    const messages: SocketMessage[] = [];
    const ws = new WebSocket(app.origin.replace('http:', 'ws:') + '/terminal?token=' + app.token, {
      origin: app.origin,
    });
    ws.on('message', (data) => messages.push(JSON.parse(data.toString()) as SocketMessage));
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'attach', id, cols: 80, rows: 24 }));
    await waitFor(() => messages.some((m) => m.status === 'live'));
    return { ws, messages };
  };
  const close = async (ws: WebSocket) => {
    ws.close();
    await once(ws, 'close');
  };
  const snapshotOf = (messages: SocketMessage[]) => {
    const replaying = messages.findIndex((m) => m.status === 'replaying');
    const output = messages[replaying + 1];
    assert.equal(output.type, 'output');
    assert.equal(messages[replaying + 2].status, 'live');
    assert.ok(typeof output.data === 'string', 'the snapshot output carries its data');
    return output.data;
  };

  // A split DECSET from the CLI, as the PTY may deliver it.
  for (const chunk of [`${ESC}[?1049h${ESC}[?10`, `02;10`, `06hfull screen`]) {
    firstPty.emit('data', chunk);
  }
  secondPty.emit('data', `${ESC}[?1049h${ESC}[?1002hlegacy screen`);

  let { ws, messages } = await connect(first.id);
  let data = snapshotOf(messages);
  assert.ok(data.endsWith(`${ESC}[?1002h${ESC}[?1006h`));
  let replayed = await replay(data);
  assert.equal(replayed.modes.mouseTrackingMode, 'drag');
  assert.equal(await mode(replayed, 1006), 1);
  assert.equal(replayed.buffer.active.type, 'alternate');

  // Live output after the snapshot is forwarded verbatim and in order.
  firstPty.emit('data', 'one');
  firstPty.emit('data', `${ESC}[?1006l${ESC}[?1016h`);
  firstPty.emit('data', 'two');
  await waitFor(() => messages.some((m) => m.data === 'two'));
  const live = messages.slice(messages.findIndex((m) => m.status === 'live') + 1);
  assert.deepEqual(
    live.filter((m) => m.type === 'output').map((m) => m.data),
    ['one', `${ESC}[?1006l${ESC}[?1016h`, 'two'],
  );
  await close(ws);

  // Same-session reconnect replays the current encoding, not the first request.
  ({ ws, messages } = await connect(first.id));
  data = snapshotOf(messages);
  replayed = await replay(data);
  assert.deepEqual(await mouse(replayed), { tracking: 'drag', sgr: 2, pixels: 1 });
  await close(ws);

  // Switching to another session never carries the first one's encoding.
  ({ ws, messages } = await connect(second.id));
  data = snapshotOf(messages);
  assert.ok(!data.includes(`${ESC}[?1006h`) && !data.includes(`${ESC}[?1016h`));
  replayed = await replay(data);
  assert.deepEqual(await mouse(replayed), { tracking: 'drag', sgr: 2, pixels: 2 });
  await close(ws);

  // RIS from the CLI clears it for the next reconnect.
  firstPty.emit('data', `${ESC}c`);
  ({ ws, messages } = await connect(first.id));
  data = snapshotOf(messages);
  replayed = await replay(data);
  assert.deepEqual(await mouse(replayed), { tracking: 'none', sgr: 2, pixels: 2 });
  await close(ws);

  assert.deepEqual(firstPty.input, [], 'no query or synthetic input reaches the PTY');
  assert.deepEqual(secondPty.input, []);
});
