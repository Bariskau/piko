import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, appendFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NativeActivity } from '../server/native-activity.ts';
const id = '11111111-1111-4111-8111-111111111111';
type TranscriptRecord = Parameters<NativeActivity['consume']>[0];
const line = (r: unknown) => JSON.stringify(r) + '\n';
// Records carrying fields outside the modelled transcript shape arrive the way the tailer
// delivers them: decoded from a raw JSONL line.
const decoded = (r: unknown): TranscriptRecord => JSON.parse(line(r));
const start = (uuid: string) => ({
  type: 'user',
  uuid,
  sessionId: id,
  message: { content: 'Synthetic user message' },
});
const done = { type: 'system', subtype: 'turn_duration', sessionId: id };
const codex = (type: string, turn_id = 'turn-1') => ({
  type: 'event_msg',
  payload: { type, turn_id },
});
test('Claude activity is the root turn, not text, tool results, child agents or stop_reason', () => {
  const changes: NativeActivity['state'][] = [],
    a = new NativeActivity({ provider: 'claude', id, onChange: (s) => changes.push({ ...s }) });
  a.consume({ ...start('foreign'), sessionId: 'other' });
  a.consume({ ...start('child'), isSidechain: true });
  a.consume({ ...start('meta'), isMeta: true });
  assert.equal(a.state.canInterrupt, false);
  a.consume(start('one'));
  const seq = a.state.activityId;
  assert.equal(a.state.canInterrupt, true);
  a.consume(
    decoded({
      type: 'assistant',
      sessionId: id,
      message: { content: [{ type: 'thinking', thinking: 'not read' }], stop_reason: 'end_turn' },
    }),
  );
  a.consume(
    decoded({
      type: 'user',
      sessionId: id,
      uuid: 'result',
      message: { content: [{ type: 'tool_result', content: 'done' }] },
    }),
  );
  a.consume({ ...done, isSidechain: true });
  assert.equal(a.state.canInterrupt, true);
  assert.equal(a.state.activityId, seq);
  a.consume(done);
  assert.equal(a.state.canInterrupt, false);
  a.consume({ ...start('slash'), message: { content: '<command-name>/model</command-name>' } });
  assert.equal(a.state.canInterrupt, false);
  a.consume(start('two'));
  assert.ok(a.state.activityId > seq);
  a.consume({ ...start('cancel'), message: { content: '[Request interrupted by user]' } });
  assert.equal(a.state.canInterrupt, false);
  assert.equal(changes.length, 4);
});
test('Codex activity matches only exact root turn lifecycle records', () => {
  const a = new NativeActivity({ provider: 'codex', id });
  a.consume(codex('task_started'));
  assert.equal(a.state.canInterrupt, false);
  a.consume({ type: 'session_meta', payload: { id } });
  a.consume(codex('task_started'));
  const seq = a.state.activityId;
  assert.equal(a.state.canInterrupt, true);
  a.consume(codex('item_completed'));
  a.consume(codex('task_complete', 'child'));
  assert.equal(a.state.canInterrupt, true);
  a.consume(codex('task_complete'));
  assert.equal(a.state.canInterrupt, false);
  a.consume(codex('task_started', 'turn-2'));
  assert.ok(a.state.activityId > seq);
  a.consume(codex('turn_aborted', 'turn-2'));
  assert.equal(a.state.canInterrupt, false);
});
test('native Escape ignores a delayed start record and duplicate lifecycle records', () => {
  const a = new NativeActivity({ provider: 'claude', id });
  a.interrupted();
  a.consume({ ...start('delayed'), timestamp: new Date(a.cancelledAt - 10).toISOString() });
  assert.equal(a.state.canInterrupt, false);
  a.consume({ ...start('new'), timestamp: new Date(a.cancelledAt + 1).toISOString() });
  assert.equal(a.state.canInterrupt, true);
  a.interrupted();
  a.consume(start('new'));
  assert.equal(a.state.canInterrupt, false, 'same turn must not reactivate');
});
test('tailing skips old unfinished history, handles split records and clears on truncation/rotation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'piko-activity-test-')),
    path = join(dir, 'native.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path, line(start('old')));
  const a = new NativeActivity({ provider: 'claude', id, path });
  await a.initialize();
  t.after(() => a.close());
  await a.poll();
  assert.equal(a.state.canInterrupt, false, 'resume does not replay old activity');
  const record = line(start('new'));
  await appendFile(path, record.slice(0, -2));
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await appendFile(path, record.slice(-2));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  await appendFile(path, line(done));
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await appendFile(path, line(start('next')));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  await writeFile(path, '');
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await appendFile(path, line(start('after-truncate')));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  await rename(path, path + '.old');
  await writeFile(path, line(start('replayed')));
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await appendFile(path, line(start('fresh')));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  a.close();
  await appendFile(path, line(start('closed')));
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
});
test('missing transcript and malformed data fail closed; a new Claude file can appear after launch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'piko-activity-test-')),
    path = join(dir, 'native.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = new NativeActivity({ provider: 'claude', id, path });
  await a.initialize();
  t.after(() => a.close());
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await writeFile(path, line(start('new')));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  await appendFile(path, 'not-json\n');
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
});
test('Codex validates file identity before accepting appended events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'piko-activity-test-')),
    path = join(dir, 'native.jsonl');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path, line({ type: 'session_meta', payload: { id: 'other' } }));
  const bad = new NativeActivity({ provider: 'codex', id, path });
  await bad.initialize();
  await appendFile(path, line(codex('task_started')));
  await bad.poll();
  assert.equal(bad.state.canInterrupt, false);
  await writeFile(
    path,
    line({ type: 'session_meta', payload: { id } }) + line(codex('task_started', 'old')),
  );
  const a = new NativeActivity({ provider: 'codex', id, path });
  await a.initialize();
  await a.poll();
  assert.equal(a.state.canInterrupt, false);
  await appendFile(path, line(codex('task_started', 'new')));
  await a.poll();
  assert.equal(a.state.canInterrupt, true);
  // Concurrent polls are ordered; both see a completion appended before Stop.
  await appendFile(path, line(codex('task_complete', 'new')));
  await Promise.all([a.poll(), a.poll()]);
  assert.equal(a.state.canInterrupt, false);
});
