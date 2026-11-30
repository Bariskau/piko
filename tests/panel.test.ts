import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceConnection,
  type PanelPort,
  type ConnectionState,
  validConnection,
} from '../extension/panel/connection.ts';
import type { PanelPortMessage } from '../extension/messages.ts';

const service = { origin: 'http://127.0.0.1:4310', token: 'a1b2c3d4' };
const paired = { type: 'service-connection', ...service } as const;
function fixture() {
  const updates: ConnectionState[] = [],
    tasks = new Map<number, () => void>();
  let next = 0,
    ports = 0,
    requests = 0,
    closed = 0;
  let answer: (value: unknown) => void = () => {
    throw Error('No outstanding request');
  };
  let deliver: (msg: PanelPortMessage) => void = () => {
    throw Error('No listener');
  };
  let disconnect: () => void = () => {
    throw Error('No port');
  };
  const controller = createServiceConnection({
    tabId: 7,
    update: (state) => updates.push(state),
    runtime: {
      connect({ name }): PanelPort {
        assert.equal(name, 'piko-panel');
        ports++;
        return {
          onMessage: {
            addListener(fn) {
              deliver = fn;
            },
          },
          onDisconnect: {
            addListener(fn) {
              disconnect = fn;
            },
          },
          disconnect() {
            closed++;
          },
        };
      },
      sendMessage(message) {
        assert.ok(ports > 0);
        assert.deepEqual(message, { type: 'connect', tabId: 7 });
        requests++;
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    },
    timers: {
      setTimeout(fn) {
        tasks.set(++next, fn);
        return next;
      },
      clearTimeout(id) {
        if (typeof id === 'number') tasks.delete(id);
      },
    },
  });
  return {
    controller,
    tasks,
    updates,
    answer: (value: unknown) => answer(value),
    emit: (msg: PanelPortMessage) => deliver(msg),
    drop: () => disconnect(),
    counts: () => ({ ports, requests, closed }),
  };
}
test('a newer port handshake beats a stale initial reply; identical handshakes preserve the chat', async () => {
  const f = fixture(),
    started = f.controller.start();
  f.emit(paired);
  f.answer({ ...service, token: 'ff' });
  await started;
  const state = f.controller.state;
  assert.deepEqual(state.connection, service);
  assert.equal(state.generation, 1);
  f.emit(paired);
  assert.equal(state.generation, 1);
  f.emit({ type: 'service-status', error: 'Disconnected' });
  assert.equal(state.connected, false);
  assert.deepEqual(state.connection, service);
  assert.equal(state.message, 'Disconnected');
  f.emit(paired);
  assert.equal(state.connected, true);
  assert.equal(state.generation, 1);
  f.emit({ ...paired, token: 'feed' });
  assert.equal(state.generation, 2);
  assert.ok(f.updates.every((update) => !update.message.includes(service.token)));
  f.controller.dispose();
  assert.equal(f.counts().closed, 1);
});
test('offline startup schedules a retry; manual retry connects and clears outstanding timers', async () => {
  const f = fixture(),
    started = f.controller.start();
  f.answer({ error: 'Run piko' });
  await started;
  assert.equal(f.controller.state.connected, false);
  assert.equal(f.tasks.size, 1);
  const retried = f.controller.retryNow();
  f.answer(service);
  await retried;
  assert.equal(f.controller.state.connected, true);
  assert.equal(f.counts().requests, 2);
  assert.equal(f.tasks.size, 0);
  f.controller.dispose();
});
test('a restarted worker gets a fresh port; disposal stops reconnection', async () => {
  const f = fixture(),
    started = f.controller.start();
  f.answer(service);
  await started;
  f.drop();
  assert.equal(f.tasks.size, 1);
  for (const [id, fn] of f.tasks) {
    f.tasks.delete(id);
    fn();
  }
  assert.equal(f.counts().ports, 2);
  f.emit(paired);
  assert.equal(f.controller.state.generation, 1);
  f.controller.dispose();
  f.drop();
  assert.equal(f.tasks.size, 0);
});
test('only a loopback HTTP origin and a hex token are accepted', () => {
  for (const value of [
    { ...service, origin: 'http://example.test' },
    { ...service, origin: service.origin + '/x' },
    { ...service, origin: 'https://127.0.0.1:4310' },
    { ...service, token: '' },
    { ...service, token: '<script>' },
    { origin: service.origin },
  ]) {
    assert.throws(() => validConnection(value), /invalid local connection/);
  }
});
