import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SelectionStore, selectionSelectors } from '../server/selection-store.ts';

type Selection = Parameters<SelectionStore['save']>[1];
type Kind = Selection['kind'];
interface Overrides {
  createdAt?: string;
  reference?: string;
  details?: { text: string };
}
// Stored snapshots only promise an optional reference; saved and indexed ones must carry it.
function referenceOf(item: { reference?: string }) {
  if (item.reference === undefined) throw new Error('Selection has no reference');
  return item.reference;
}
// `details` is a pass-through field outside the stored schema, so read it as unknown data.
function detailText(item: object): unknown {
  return 'details' in item &&
    typeof item.details === 'object' &&
    item.details !== null &&
    'text' in item.details
    ? item.details.text
    : undefined;
}
const snapshot = (kind: Kind = 'shot', extra: Overrides = {}) => ({
  id: randomUUID(),
  kind,
  createdAt: new Date().toISOString(),
  label: 'Synthetic attachment',
  details: { text: 'fixture' },
  ...extra,
});
async function fixture() {
  const storage = await mkdtemp(join(tmpdir(), 'piko-selection-store-'));
  const session = randomUUID();
  return {
    storage,
    session,
    folder: join(storage, 'selections', session),
    store: new SelectionStore(storage),
  };
}

test('references allocate one serial per conversation, survive restart, and preserve snapshots', async () => {
  const { storage, session, folder, store } = await fixture();
  const kinds: Kind[] = ['shot', 'pick', 'region', 'grid', 'shot'];
  const items = await Promise.all(kinds.map((kind) => store.save(session, snapshot(kind))));
  assert.deepEqual(
    items.map((item) => item.reference),
    ['[SS:1]', '[Element:2]', '[Region:3]', '[Map:4]', '[SS:5]'],
  );
  const reopened = new SelectionStore(storage);
  for (const item of items) {
    assert.deepEqual(await reopened.get(session, referenceOf(item)), item);
    assert.deepEqual(await reopened.get(session, item.id), item);
    assert.deepEqual(JSON.parse(await readFile(join(folder, item.id + '.json'), 'utf8')), item);
  }
  assert.equal((await reopened.list(session)).length, 5);
  assert.equal((await reopened.save(session, snapshot('pick'))).reference, '[Element:6]');
});

test('legacy snapshots gain stable references without rewriting their immutable files', async () => {
  const { storage, session, folder, store } = await fixture();
  await mkdir(folder, { recursive: true });
  const earlier = snapshot('pick', { createdAt: '2026-01-01T00:00:00Z' });
  const later = snapshot('shot', { createdAt: '2026-01-02T00:00:00Z' });
  for (const item of [later, earlier])
    await writeFile(join(folder, item.id + '.json'), JSON.stringify(item, null, 2));
  assert.equal((await store.get(session, earlier.id)).reference, '[Element:1]');
  assert.equal((await store.get(session, later.id)).reference, '[SS:2]');
  for (const item of [earlier, later])
    assert.equal(
      await readFile(join(folder, item.id + '.json'), 'utf8'),
      JSON.stringify(item, null, 2),
    );
  assert.equal((await new SelectionStore(storage).get(session, '[SS:2]')).id, later.id);
  assert.equal((await store.save(session, snapshot())).reference, '[SS:3]');
});

test('missing snapshots never reuse an old alias, and a missing index recovers saved references', async () => {
  const { storage, session, folder, store } = await fixture();
  const first = await store.save(session, snapshot());
  const second = await store.save(session, snapshot('pick'));
  await unlink(join(folder, first.id + '.json'));
  await assert.rejects(
    store.get(session, referenceOf(first)),
    /not found in this conversation/,
  );
  assert.equal((await store.save(session, snapshot())).reference, '[SS:3]');
  await unlink(join(folder, 'references.json'));
  const recovered = new SelectionStore(storage);
  assert.equal((await recovered.get(session, referenceOf(second))).id, second.id);
  assert.equal((await recovered.save(session, snapshot())).reference, '[SS:4]');
});

test('references and UUIDs resolve only in their own conversation', async () => {
  const { session, store } = await fixture();
  const other = randomUUID();
  const a = await store.save(session, snapshot('shot', { details: { text: 'A' } }));
  const b = await store.save(other, snapshot('shot', { details: { text: 'B' } }));
  assert.equal(a.reference, b.reference);
  assert.equal(detailText(await store.get(session, referenceOf(a))), 'A');
  assert.equal(detailText(await store.get(other, referenceOf(b))), 'B');
  await assert.rejects(store.get(session, b.id), /not found/);
  await assert.rejects(store.get(other, a.id), /not found/);
  await assert.rejects(store.get(session, '[SS:2]'), /not found/);
  await assert.rejects(store.get('../../elsewhere', '[SS:1]'), /Invalid session/);
});

test('failed publication reserves its serial and duplicate UUIDs never overwrite snapshots', async () => {
  const { session, folder, store } = await fixture();
  const failed = snapshot();
  await mkdir(join(folder, failed.id + '.json'), { recursive: true });
  await assert.rejects(store.save(session, failed));
  const saved = await store.save(session, snapshot('pick'));
  assert.equal(saved.reference, '[Element:2]', 'failed allocation is never reused');
  await assert.rejects(store.get(session, '[SS:1]'), /not found/);
  await assert.rejects(
    store.save(session, { ...saved, label: 'Overwrite attempt' }),
    /already exists/,
  );
  assert.deepEqual(await store.get(session, saved.id), saved);
});

test('malformed indexes, serial collisions, and altered snapshot references fail without resetting history', async () => {
  const { session, folder, store } = await fixture();
  const a = await store.save(session, snapshot());
  const b = await store.save(session, snapshot('pick'));
  const path = join(folder, 'references.json');
  const original = await readFile(path, 'utf8');
  for (const malformed of [
    '{',
    JSON.stringify({ version: 1, next: 0, entries: {} }),
    JSON.stringify({ version: 1, next: 3, entries: { [a.id]: '[SS:1]', [b.id]: '[Element:1]' } }),
  ]) {
    await writeFile(path, malformed);
    await assert.rejects(store.list(session));
    assert.equal(await readFile(path, 'utf8'), malformed);
  }
  await writeFile(path, original);
  await writeFile(join(folder, a.id + '.json'), JSON.stringify({ ...a, reference: '[SS:99]' }));
  await assert.rejects(store.get(session, a.id), /does not match/);
  assert.equal(
    (await store.get(session, b.id)).reference,
    '[Element:2]',
    'a failed operation does not poison the queue',
  );
});

test('recovery rejects orphan conflicts, unsafe serials and symlinked index files', async () => {
  for (const reference of ['[SS:1]', '[Element:2]', '[SS:9007199254740991]']) {
    const { session, folder, store } = await fixture();
    await store.save(session, snapshot());
    const orphan = snapshot('shot', { reference });
    await writeFile(join(folder, orphan.id + '.json'), JSON.stringify(orphan));
    await assert.rejects(store.list(session), /Conflicting/);
  }
  const { session, folder, store } = await fixture();
  await store.save(session, snapshot());
  const safe = await readFile(join(folder, 'references.json'), 'utf8');
  await unlink(join(folder, 'references.json'));
  await writeFile(join(folder, 'valid-index.json'), safe);
  await symlink(join(folder, 'valid-index.json'), join(folder, 'references.json'));
  await assert.rejects(store.list(session));
});

test('selection selectors validate exact aliases and legacy UUID URIs', () => {
  const id = randomUUID();
  assert.deepEqual(selectionSelectors({ id, uri: 'piko://selection/' + id, reference: '[SS:1]' }), [
    id,
    '[SS:1]',
  ]);
  for (const reference of [
    '[SS:0]',
    '[SS:01]',
    '[SS:-1]',
    '[SS:1] extra',
    '[Unknown:1]',
    '[SS:9007199254740992]',
    '../x',
    1,
  ]) {
    assert.throws(() => selectionSelectors({ reference }), /Invalid/);
  }
  for (const args of [
    {},
    null,
    [],
    { id: '../x' },
    { uri: 'https://example.test/' + id },
    { uri: 'piko://selection/' + id + '/x' },
    { reference: '[SS:1]', session: randomUUID() },
  ])
    assert.throws(() => selectionSelectors(args));
});
