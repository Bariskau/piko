import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, must, standIn } from './support/panel-fixtures.ts';

// Folders must never be read: constructing a FileReader fails the test.
let readers = 0;
Reflect.set(
  globalThis,
  'FileReader',
  class {
    constructor() {
      readers++;
      throw new Error('FileReader used on a drop');
    }
  },
);
const { dropDescriptors, planDrop, createDragGesture, createDropController } =
  await import('../extension/panel/lib/drop.ts');

type DropItem = Parameters<ReturnType<typeof createDropController>['drop']>[0][number];

const forbidden = (name: string) => (): never => {
  throw new Error(name + ' must not be called');
};
// A real five-byte file, as a browser hands one over.
const textFile = (name: string, type = 'text/plain') => new File(['hello'], name, { type });
function folderItem(name: string, log: string[]) {
  return {
    kind: 'file',
    webkitGetAsEntry() {
      log.push('entry:' + name);
      return {
        isDirectory: true,
        isFile: false,
        name,
        fullPath: '/' + name,
        createReader: forbidden('createReader'),
        file: forbidden('file'),
      };
    },
    getAsFile: forbidden('getAsFile on a folder'),
  };
}
function fileItem(name: string, log: string[], type = 'text/plain') {
  const file = textFile(name, type);
  return {
    kind: 'file',
    file,
    webkitGetAsEntry() {
      log.push('entry:' + name);
      return { isDirectory: false, isFile: true, name, file: forbidden('file') };
    },
    getAsFile() {
      return file;
    },
  };
}
// A drop's DataTransfer, reduced to what the panel reads from it.
const transfer = (items: object[], files: File[] = []) =>
  standIn<DataTransfer>({ types: ['Files'], files, items }, ['types', 'files', 'items']);

test('a folder-only drop with an empty FileList becomes one directory descriptor, untraversed', () => {
  const log: string[] = [];
  const items = dropDescriptors(transfer([folderItem('src', log)], []));
  assert.deepEqual(items, [{ name: 'src', kind: 'directory' }]);
  assert.deepEqual(log, ['entry:src'], 'the entry is read once');
  assert.deepEqual(planDrop(items, { token: 't1' }), {
    action: 'paths',
    token: 't1',
    items: [{ name: 'src', kind: 'directory' }],
  });
  assert.equal(readers, 0);
});

test('a mixed drop keeps top-level order and goes in as native paths', () => {
  const log: string[] = [];
  const items = dropDescriptors(
    transfer([fileItem('a.txt', log), folderItem('assets', log), fileItem('b.md', log)]),
  );
  assert.deepEqual(
    items.map(({ name, kind }) => ({ name, kind })),
    [
      { name: 'a.txt', kind: 'file' },
      { name: 'assets', kind: 'directory' },
      { name: 'b.md', kind: 'file' },
    ],
  );
  assert.deepEqual(planDrop(items, { token: 't2' }), {
    action: 'paths',
    token: 't2',
    items: [
      { name: 'a.txt', kind: 'file' },
      { name: 'assets', kind: 'directory' },
      { name: 'b.md', kind: 'file' },
    ],
  });
  assert.equal(readers, 0);
});

test('without a native token a folder or mixed drop is refused; nothing is uploaded', () => {
  const log: string[] = [];
  const folder = planDrop(dropDescriptors(transfer([folderItem('src', log)])), { token: null });
  assert.equal(folder.action, 'error');
  assert.match(folder.message, /Use \+ file to choose the folder/);
  assert.ok(!('files' in folder));
  const mixed = planDrop(
    dropDescriptors(transfer([fileItem('a.txt', log), folderItem('src', log)])),
    {},
  );
  assert.equal(mixed.action, 'error', 'no partial upload of the files in a mixed drop');
  assert.ok(!/\/src|\/folder/.test(mixed.message), 'no invented path');
});

test('plain files keep the existing copy upload when preparation failed', () => {
  const log: string[] = [],
    items = dropDescriptors(
      transfer([fileItem('a.txt', log), fileItem('b.png', log, 'image/png')]),
    );
  const plan = planDrop(items, { token: null });
  assert.equal(plan.action, 'upload');
  assert.deepEqual(
    plan.files.map((f) => f.name),
    ['a.txt', 'b.png'],
  );
  // Browsers without entries (and synthetic transfers) still drop plain files.
  const legacy = dropDescriptors(
    standIn<DataTransfer>({ types: ['Files'], files: [textFile('c.txt')] }, ['types', 'files']),
  );
  assert.equal(planDrop(legacy).action, 'upload');
});

test('files go in as native paths too when a token is ready', () => {
  const log: string[] = [],
    plan = planDrop(dropDescriptors(transfer([fileItem('a.txt', log)])), { token: 't3' });
  assert.deepEqual(plan, {
    action: 'paths',
    token: 't3',
    items: [{ name: 'a.txt', kind: 'file' }],
  });
});

test('an item that could be a folder is never uploaded', () => {
  // No MIME type and no entry: nothing tells this 96-byte item apart from a folder.
  const blank = new File([new Uint8Array(96)], 'build');
  const items = dropDescriptors(
    transfer([{ kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => blank }]),
  );
  assert.deepEqual(items, [{ name: 'build', kind: 'unknown' }]);
  for (const token of [null, 't4']) assert.equal(planDrop(items, { token }).action, 'error');
  assert.deepEqual(
    dropDescriptors(transfer([{ kind: 'string', getAsString: forbidden('getAsString') }])),
    [],
    'non-file items are ignored',
  );
  assert.deepEqual(planDrop([]), { action: 'none' });
});

test('one prepare request per gesture; a new terminal or an expired gesture prepares again', async () => {
  let clock = 0;
  const prepared: string[] = [];
  const gesture = createDragGesture({
    prepare: (id) => {
      prepared.push(id);
      return Promise.resolve('tok-' + prepared.length);
    },
    now: () => clock,
    ttl: 1000,
  });
  const first = must(gesture.over('s1'));
  gesture.over('s1');
  gesture.over('s1');
  assert.deepEqual(prepared, ['s1'], 'duplicate dragover never re-prepares');
  await first.ready;
  assert.equal(first.token, 'tok-1');
  const taken = gesture.take();
  assert.equal(taken, first);
  assert.equal(gesture.take(), null, 'a token is handed to one drop only');
  gesture.over('s1');
  gesture.over('s2');
  assert.deepEqual(prepared, ['s1', 's1', 's2'], 'a different terminal starts its own gesture');
  const stale = must(gesture.take());
  assert.equal(stale.sessionId, 's2', 'the drop keeps the terminal the drag was prepared over');
  gesture.over('s3');
  clock = 2000;
  const expired = must(gesture.take());
  assert.equal(expired.sessionId, 's3');
  assert.equal(expired.token, null, 'an expired gesture has no token');
  gesture.over('s4');
  gesture.reset();
  assert.equal(gesture.take(), null, 'reset cancels the gesture');
});

test('a failed or empty prepare leaves the gesture without a token and never rejects', async () => {
  const failing = createDragGesture({
    prepare: () => Promise.reject(new Error('No native drag in progress.')),
  });
  const g = must(failing.over('s1'));
  await g.ready;
  assert.equal(g.token, null);
  assert.ok(g.failed instanceof Error);
  assert.match(g.failed.message, /No native drag/);
  const throwing = createDragGesture({
    prepare: () => {
      throw new Error('offline');
    },
  });
  const t = must(throwing.over('s1'));
  await t.ready;
  assert.equal(t.token, null);
  // An older service answers without a drag token: wire JSON is untyped, so it arrives undefined.
  const tokenless: { dragToken: string } = JSON.parse('{}');
  const empty = createDragGesture({ prepare: () => Promise.resolve(tokenless.dragToken) });
  const e = must(empty.over('s1'));
  await e.ready;
  assert.equal(e.token, null);
  assert.ok(e.failed);
});

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// A drop controller over fake terminals; `prepare` decides when the native token arrives.
function dropHarness(
  prepare: (id: string) => Promise<string> = (id) => Promise.resolve('tok-' + id),
) {
  const shown: { sessionId: string; live: boolean; busy: boolean; onSend?: () => void } = {
      sessionId: 's1',
      live: true,
      busy: false,
    },
    prepared: string[] = [],
    sent: unknown[][] = [],
    notices: string[] = [];
  let focused = 0;
  const controller = createDropController({
    prepare: (id) => {
      prepared.push(id);
      return prepare(id);
    },
    currentSession: () => shown.sessionId,
    isLive: () => shown.live,
    canDrop: () => !!shown.sessionId && shown.live,
    isBusy: () => shown.busy,
    run: async (task) => {
      shown.busy = true;
      try {
        return await task();
      } catch (error) {
        notices.push('error:' + message(error));
      } finally {
        shown.busy = false;
      }
    },
    send: {
      paths: async (id, token, items) => {
        sent.push(['paths', id, token, items]);
        shown.onSend?.();
        return { message: 'paths added' };
      },
      files: async (id, files) => {
        sent.push(['files', id, files.map((f) => f.name)]);
        return { message: 'files added' };
      },
    },
    flash: (text) => notices.push('flash:' + text),
    showError: (error) => notices.push('error:' + message(error)),
    focus: () => {
      focused++;
    },
    prepareWait: 20,
  });
  // The newest notice or error the user was shown.
  const lastNotice = () => must(notices.at(-1), 'nothing was shown to the user');
  return { shown, prepared, sent, notices, lastNotice, controller, focused: () => focused };
}
const file = (name: string): DropItem => ({ name, kind: 'file', file: textFile(name) });
const folder = (name: string): DropItem => ({ name, kind: 'directory' });

test('a native folder token is used by one drop only; a second drop must drag again', async () => {
  const { prepared, sent, notices, lastNotice, controller, focused } = dropHarness();
  controller.over();
  controller.over();
  await controller.drop([folder('src')]);
  assert.deepEqual(prepared, ['s1'], 'one prepare per gesture');
  assert.deepEqual(sent, [['paths', 's1', 'tok-s1', [{ name: 'src', kind: 'directory' }]]]);
  assert.deepEqual(notices, ['flash:paths added']);
  assert.equal(focused(), 1);
  await controller.drop([folder('src')]);
  assert.equal(sent.length, 1, 'the spent token is never reused');
  assert.match(lastNotice(), /^error:Drag the files or folders onto the terminal again/);
});

test('a drop prepared over one terminal never goes to another', async () => {
  const { shown, sent, lastNotice, controller } = dropHarness();
  controller.over();
  shown.sessionId = 's2';
  await controller.drop([file('a.txt')]);
  assert.deepEqual(sent, []);
  assert.match(lastNotice(), /Drag the files or folders onto the terminal again/);
});

test('a preparation that finishes after a terminal switch inserts nothing anywhere', async () => {
  const late = deferred<string>();
  const { shown, sent, lastNotice, controller, focused } = dropHarness(() => late.promise);
  controller.over();
  const dropping = controller.drop([folder('late-folder')]);
  shown.sessionId = 's2';
  late.resolve('tok-late');
  await dropping;
  assert.deepEqual(sent, []);
  assert.match(lastNotice(), /^flash:Nothing was inserted/);
  assert.equal(focused(), 0);
});

test('a terminal that stops being live before the token arrives receives nothing', async () => {
  const { shown, sent, lastNotice, controller } = dropHarness();
  controller.over();
  const dropping = controller.drop([file('a.txt')]);
  shown.live = false;
  await dropping;
  assert.deepEqual(sent, []);
  assert.match(lastNotice(), /^flash:Nothing was inserted/);
});

test('a second drop while the first is still being added is refused, not queued', async () => {
  const slow = deferred<string>();
  const { sent, lastNotice, controller } = dropHarness(() => slow.promise);
  controller.over();
  const first = controller.drop([file('a.txt')]);
  controller.over();
  assert.equal(controller.drop([file('b.txt')]), undefined);
  assert.match(lastNotice(), /previous drop is still being added/);
  slow.resolve('tok');
  await first;
  assert.equal(sent.length, 1);
});

test('without a token in time, plain files fall back to upload and folders are refused', async () => {
  const { sent, lastNotice, controller } = dropHarness(() => new Promise<string>(() => {}));
  controller.over();
  await controller.drop([file('a.txt')]);
  assert.deepEqual(sent, [['files', 's1', ['a.txt']]]);
  controller.over();
  await controller.drop([file('a.txt'), folder('src')]);
  assert.equal(sent.length, 1, 'no partial upload of a mixed drop');
  assert.match(lastNotice(), /^error:Piko could not read the folder path/);
});

test('when the user switches while paths are sent, the notice names the original terminal', async () => {
  const { shown, sent, lastNotice, controller, focused } = dropHarness();
  shown.onSend = () => {
    shown.sessionId = 's2';
  };
  controller.over();
  await controller.drop([file('a.txt')]);
  assert.equal(sent[0][1], 's1');
  assert.match(lastNotice(), /Paths were added to the terminal you dropped them on/);
  assert.equal(focused(), 0, 'focus stays on the terminal now shown');
});

test('reset cancels the gesture so a later drop asks to drag again', async () => {
  const { sent, lastNotice, controller } = dropHarness();
  controller.over();
  controller.reset();
  await controller.drop([file('a.txt')]);
  assert.deepEqual(sent, []);
  assert.match(lastNotice(), /Drag the files or folders onto the terminal again/);
  assert.equal(controller.drop([]), undefined, 'an empty drop does nothing');
});
