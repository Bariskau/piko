import test from 'node:test';
import assert from 'node:assert/strict';

import { storageScope, createScopedStorage } from '../extension/panel/lib/storage.ts';
import { filterSessions, matchSessions, safeImage, sessionTime } from '../extension/panel/lib/format.ts';
import * as format from '../extension/panel/lib/format.ts';
import { createFeedback } from '../extension/panel/stores/feedback.ts';
import { createSelections } from '../extension/panel/lib/selections.ts';
import { shortcutAction } from '../extension/panel/lib/shortcuts.ts';
import {
  stopAvailability,
  supersedesInterrupt,
  createInterruptController,
} from '../extension/panel/lib/stop.ts';
import { deferred, must } from './support/panel-fixtures.ts';
import type { Deferred } from './support/panel-fixtures.ts';
import type {
  InterruptResult,
  Selection,
  SelectionKind,
  Session,
  TerminalStatus,
  TerminalStatusName,
} from '../extension/panel/types.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, String(v)),
    removeItem: (k: string) => map.delete(k),
  };
}

test('storage scope follows the side panel tabId, else standalone', () => {
  assert.equal(storageScope('?tabId=7'), 'tab.7');
  assert.equal(storageScope('?tabId=0'), 'standalone');
  assert.equal(storageScope('?tabId=abc'), 'standalone');
  assert.equal(storageScope(''), 'standalone');
  // A caller outside the type contract (no query string at all) still gets a scope.
  assert.equal(Reflect.apply(storageScope, undefined, [undefined]), 'standalone');
});

test('two Chrome tabs never select each other’s chat; reload restores the same one', () => {
  const backing = memoryStorage(),
    local = () => backing;
  const tabA = createScopedStorage(storageScope('?tabId=11'), local);
  const tabB = createScopedStorage(storageScope('?tabId=12'), local);
  const standalone = createScopedStorage(storageScope(''), local);
  tabA.set('session', 'session-a');
  tabA.set('project', 'project-a');
  tabB.set('session', 'session-b');
  assert.equal(tabA.get('session'), 'session-a');
  assert.equal(tabB.get('session'), 'session-b');
  assert.equal(tabB.get('project'), null);
  assert.equal(standalone.get('session'), null);
  const reloadedA = createScopedStorage(storageScope('?tabId=11'), local);
  assert.equal(reloadedA.get('session'), 'session-a');
  tabA.set('session', null);
  assert.equal(reloadedA.get('session'), null);
  assert.equal(tabB.get('session'), 'session-b');
  assert.ok(![...backing.map.keys()].includes('piko-next.session'), 'no unscoped global key');
});

test('unavailable storage degrades to no restore instead of throwing', () => {
  const broken = createScopedStorage('tab.1', () => {
    throw new Error('denied');
  });
  assert.equal(broken.get('session'), null);
  assert.doesNotThrow(() => broken.set('session', 'x'));
});

// A saved conversation; the fields a test does not name are those of an exited Claude chat.
const chat = (fields: Pick<Session, 'id' | 'createdAt'> & Partial<Session>): Session => ({
  provider: 'claude',
  projectId: 'p',
  title: '',
  status: 'exited',
  ...fields,
});

test('sessions are filtered by project, engine and title query, newest first', () => {
  const list = [
    chat({
      id: '1',
      projectId: 'p',
      provider: 'claude',
      title: 'claude · site',
      createdAt: '2026-01-01T00:00:00Z',
    }),
    chat({
      id: '2',
      projectId: 'p',
      provider: 'codex',
      title: 'codex · site',
      createdAt: '2026-01-02T00:00:00Z',
    }),
    chat({
      id: '3',
      projectId: 'q',
      provider: 'claude',
      title: 'claude · other',
      createdAt: '2026-01-03T00:00:00Z',
    }),
  ];
  assert.deepEqual(
    filterSessions(list, { projectId: 'p' }).map((s) => s.id),
    ['2', '1'],
  );
  assert.deepEqual(
    filterSessions(list, { projectId: 'p', provider: 'claude' }).map((s) => s.id),
    ['1'],
  );
  assert.deepEqual(
    filterSessions(list, { query: 'OTHER' }).map((s) => s.id),
    ['3'],
  );
  // Filtering an already sorted list keeps its order and sorts nothing again.
  const sorted = filterSessions(list, {});
  assert.deepEqual(
    matchSessions(sorted, { provider: 'claude' }).map((s) => s.id),
    ['3', '1'],
  );
  assert.deepEqual(
    matchSessions(list, { projectId: 'p' }).map((s) => s.id),
    ['1', '2'],
    'input order, unsorted',
  );
});

test('only data image URLs are rendered as selection images', () => {
  assert.equal(safeImage('data:image/png;base64,AAAA'), true);
  assert.equal(safeImage('https://example.com/a.png'), false);
  assert.equal(safeImage('data:text/html;base64,AAAA'), false);
  assert.equal(safeImage({ data: 'AAAA' }), false);
});

test('Piko keeps no terminal elapsed-time clock of its own', () => {
  assert.equal(Reflect.get(format, 'formatElapsed'), undefined);
});

// Injectable timers: no callback is ever scheduled, so the 3s default is checked exactly. The
// store expects Node's timer handle, so each fake timer is keyed by a real one that was cancelled
// before it could run.
type TimerHandle = ReturnType<typeof setTimeout>;
function fakeTimers() {
  const timers = new Map<TimerHandle, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const handle = setTimeout(() => {}, 0);
      clearTimeout(handle);
      timers.set(handle, { fn, ms });
      return handle;
    },
    clearTimer: (handle: TimerHandle) => timers.delete(handle),
    fire(handle: TimerHandle) {
      const t = timers.get(handle);
      timers.delete(handle);
      t?.fn();
    },
  };
}

test('a notice closes by itself after 3 seconds', () => {
  const clock = fakeTimers();
  const feedback = createFeedback(clock);
  feedback.flash('Saved.');
  assert.equal(feedback.notice.value, 'Saved.');
  const [[id, timer]] = [...clock.timers];
  assert.equal(timer.ms, 3000, 'default timeout is 3000ms');
  clock.fire(id);
  assert.equal(feedback.notice.value, '');
});

test('a notice can be dismissed by hand and its timer is cleared', () => {
  const clock = fakeTimers();
  const feedback = createFeedback(clock);
  feedback.flash('Saved.');
  feedback.dismissNotice();
  assert.equal(feedback.notice.value, '');
  assert.equal(clock.timers.size, 0, 'no pending close timer');
});

test('an old notice timer never closes its replacement', () => {
  const clock = fakeTimers();
  const feedback = createFeedback(clock);
  feedback.flash('first');
  const [[firstId, first]] = [...clock.timers];
  feedback.flash('second');
  assert.equal(clock.timers.has(firstId), false, 'the old timer is cleared');
  first.fn();
  assert.equal(feedback.notice.value, 'second', 'even a timer that already fired is ignored');
  const [[secondId]] = [...clock.timers];
  clock.fire(secondId);
  assert.equal(feedback.notice.value, '');
});

test('a notice carries its tone; a replacement never keeps the previous tone or icon', () => {
  const clock = fakeTimers();
  const feedback = createFeedback(clock);
  feedback.flash('Click an element.', { icon: 'pick' });
  assert.deepEqual(feedback.noticeKind.value, { tone: 'info', icon: 'pick' });
  feedback.flash('Added.', { tone: 'success' });
  assert.deepEqual(feedback.noticeKind.value, { tone: 'success', icon: null });
  assert.equal(clock.timers.size, 1, 'one timer for the replacement only');
  feedback.flash('Plain.');
  assert.deepEqual(feedback.noticeKind.value, { tone: 'info', icon: null });
});

test('errors keep their explicit dismiss; dispose stops the notice timer', () => {
  const clock = fakeTimers();
  const feedback = createFeedback(clock);
  feedback.showError(new Error('broken'));
  feedback.flash('note');
  assert.equal(clock.timers.size, 1, 'only the notice has a timer');
  feedback.dispose();
  assert.equal(clock.timers.size, 0);
  feedback.flash('late');
  assert.equal(feedback.notice.value, 'note', 'no notice after dispose');
  assert.equal(feedback.error.value, 'broken', 'error stays until dismissed');
  feedback.clearError();
  assert.equal(feedback.error.value, null);
});

const sel = (n: number, kind: SelectionKind = 'pick', prefix = 'Element'): Selection => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  kind,
  label: 'item ' + n,
  reference: `[${prefix}:${n}]`,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
});

test('known references resolve; unknown, fake and other-session references do not', () => {
  let changes = 0;
  const selections = createSelections({
    // Never asked here: the test only remembers and resolves.
    api: { selections: async () => [] },
    currentSession: () => 's1',
    isLive: () => true,
    showError() {},
    show() {},
    onChange: () => changes++,
  });
  selections.remember(sel(1));
  selections.remember(sel(1));
  assert.equal(changes, 1, 'a duplicate changes nothing');
  assert.equal(selections.resolve({ reference: '[Element:1]' }), sel(1).id);
  assert.equal(selections.resolve({ id: sel(1).id }), sel(1).id, 'legacy UUID reference');
  assert.equal(selections.resolve({ reference: '[Element:2]' }), null);
  assert.equal(selections.resolve({ reference: '[SS:1]' }), null, 'same serial, other kind');
  assert.equal(selections.resolve({ id: '0f8fad5b-d9cb-469f-a165-70867728950e' }), null);
  selections.reset();
  assert.equal(changes, 2);
  assert.equal(selections.resolve({ reference: '[Element:1]' }), null, 'reset on session switch');
});

test('a stale list load never drops a selection captured while it was in flight', async () => {
  const load = deferred<Selection[]>();
  const selections = createSelections({
    api: { selections: () => load.promise },
    currentSession: () => 's1',
    isLive: () => true,
    showError() {},
    show() {},
  });
  const loading = selections.load('s1');
  selections.remember(sel(3, 'shot', 'SS'));
  load.resolve([sel(1), sel(2, 'region', 'Region')]);
  await loading;
  assert.deepEqual(
    selections.list.map((s) => s.reference),
    ['[Element:1]', '[Region:2]', '[SS:3]'],
  );
  assert.equal(selections.resolve({ reference: '[SS:3]' }), sel(3).id);
});

test('a list that arrives after a session switch is ignored', async () => {
  const load = deferred<Selection[]>();
  let current = 's1';
  const selections = createSelections({
    api: { selections: () => load.promise },
    currentSession: () => current,
    isLive: () => true,
    showError() {},
    show() {},
  });
  const loading = selections.load('s1');
  current = 's2';
  selections.reset();
  load.resolve([sel(1)]);
  await loading;
  assert.deepEqual(selections.list, []);
});

test('page shortcuts use Option/Alt by physical key and never Cmd/Ctrl combos the browser owns', () => {
  type Modifiers = Record<'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey', boolean>;
  const key = (code: string, mods: Partial<Modifiers> = {}) => ({
    code,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    ...mods,
  });
  assert.equal(shortcutAction(key('KeyH', { altKey: true })), 'conversations');
  assert.equal(shortcutAction(key('KeyN', { altKey: true })), 'newChat');
  assert.equal(shortcutAction(key('Comma', { altKey: true })), 'settings');
  assert.equal(shortcutAction(key('KeyH', { metaKey: true })), null, '⌘H is left to macOS');
  assert.equal(
    shortcutAction(key('KeyH', { ctrlKey: true })),
    null,
    'Ctrl+H stays a backspace for terminals',
  );
  assert.equal(shortcutAction(key('KeyH', { altKey: true, metaKey: true })), null);
  assert.equal(shortcutAction(key('KeyH')), null);
  assert.equal(shortcutAction(key('KeyX', { altKey: true })), null);
});

test('history sorts by last activity, falling back to creation time', () => {
  const list = [
    chat({ id: 'old', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
    chat({ id: 'new', createdAt: '2026-01-03T00:00:00Z' }),
  ];
  assert.equal(sessionTime(list[0]), Date.parse('2026-01-05T00:00:00Z'));
  assert.deepEqual(
    filterSessions(list, {}).map((s) => s.id),
    ['old', 'new'],
  );
});

test('Stop is enabled only for a live, interruptible activity with an id and no pending request', () => {
  const live = (extra: Partial<TerminalStatus> = {}): TerminalStatus => ({
    status: 'live',
    canInterrupt: true,
    activityId: 3,
    ...extra,
  });
  assert.deepEqual(stopAvailability(live(), null), { enabled: true, reason: null });
  assert.match(
    must(stopAvailability(live({ canInterrupt: false }), null).reason),
    /idle/,
    'idle live process',
  );
  assert.equal(
    stopAvailability({ status: 'live' }, null).enabled,
    false,
    'missing metadata (older server)',
  );
  // Wire JSON is untyped: a service could send a truthy string where a boolean belongs.
  const stringly: TerminalStatus = JSON.parse(
    '{"status":"live","canInterrupt":"true","activityId":3}',
  );
  assert.equal(stopAvailability(stringly, null).enabled, false, 'only boolean true counts');
  assert.equal(
    stopAvailability(live({ activityId: undefined }), null).enabled,
    false,
    'no activity id',
  );
  assert.equal(
    stopAvailability(live({ activityId: 1.5 }), null).enabled,
    false,
    'non-integer activity id',
  );
  assert.match(
    must(stopAvailability(live(), { sessionId: 's1', activityId: 3, phase: 'pending' }).reason),
    /Stopping/,
    'pending request',
  );
  assert.match(
    must(stopAvailability(live(), { sessionId: 's1', activityId: 3, phase: 'spent' }).reason),
    /already ended/,
    'interrupted:false spends the activity',
  );
  const reconnecting: TerminalStatusName[] = [
    'connecting',
    'replaying',
    'disconnected',
    'error',
    'starting',
  ];
  for (const status of reconnecting)
    assert.match(must(stopAvailability(live({ status }), null).reason), /reconnecting/, status);
  assert.match(must(stopAvailability(live({ status: 'exited' }), null).reason), /exited/);
  assert.equal(stopAvailability(null, null).enabled, false);
});

test('only authoritative state supersedes an interrupt record; repeated stale busy state does not', () => {
  assert.equal(
    supersedesInterrupt({ status: 'live', canInterrupt: true, activityId: 3 }, 3),
    false,
    'same busy activity repeated',
  );
  assert.equal(
    supersedesInterrupt({ status: 'live', canInterrupt: true, activityId: 4 }, 3),
    true,
    'a different activity',
  );
  assert.equal(
    supersedesInterrupt({ status: 'live', canInterrupt: false, activityId: 3 }, 3),
    true,
    'server published not interruptible',
  );
  assert.equal(supersedesInterrupt({ status: 'live' }, 3), true, 'metadata-less live state');
  const notLive: TerminalStatusName[] = [
    'replaying',
    'connecting',
    'disconnected',
    'exited',
    'error',
  ];
  for (const status of notLive)
    assert.equal(
      supersedesInterrupt({ status, canInterrupt: true, activityId: 3 }, 3),
      true,
      status + ' (a reconnect snapshot decides afresh)',
    );
  assert.equal(supersedesInterrupt(null, 3), true);
});

// A Stop controller over one fake terminal; `answer` settles the in-flight interrupt request.
function stopHarness(
  status: TerminalStatus = { status: 'live', canInterrupt: true, activityId: 3 },
) {
  const shown: { sessionId: string | null; status: TerminalStatus | null } = {
      sessionId: 's1',
      status,
    },
    sent: Array<[string, number]> = [],
    events: string[] = [],
    answers: Array<{
      resolve: (result: InterruptResult) => void;
      reject: (error: Error) => void;
    }> = [];
  const controller = createInterruptController({
    current: () => shown,
    interrupt: (id, activityId) => {
      sent.push([id, activityId]);
      return new Promise<InterruptResult>((resolve, reject) => {
        answers.push({ resolve, reject });
      });
    },
    render: () => events.push('render'),
    onAnswered: (id) => events.push('answered:' + id),
    onFailed: (error) =>
      events.push('failed:' + (error instanceof Error ? error.message : String(error))),
  });
  const state = (next: TerminalStatus) => {
    shown.status = next;
    controller.settle(next);
  };
  const answer = () => must(answers.at(-1), 'no interrupt request is in flight');
  return { shown, sent, events, controller, state, answer };
}

test('Stop sends one interrupt per activity and stays off until authoritative state supersedes it', async () => {
  const { sent, events, controller, state, answer } = stopHarness();
  assert.equal(controller.availability().enabled, true);
  const pending = controller.request();
  assert.equal(controller.request(), null, 'a rapid second click sends nothing');
  assert.deepEqual(sent, [['s1', 3]], 'one request carrying the clicked activityId');
  assert.match(must(controller.availability().reason), /Stopping/);
  state({ status: 'live', canInterrupt: true, activityId: 3 });
  assert.equal(
    controller.availability().enabled,
    false,
    'a repeated busy message for the same activity is stale',
  );
  answer().resolve({ ok: true, interrupted: true });
  await pending;
  assert.equal(
    controller.availability().enabled,
    false,
    'interrupted:true alone never re-enables Stop',
  );
  assert.deepEqual(events, ['render', 'answered:s1']);
  state({ status: 'live', canInterrupt: false, activityId: 3 });
  assert.equal(
    controller.block,
    null,
    'the server’s own not-interruptible state releases the record',
  );
  assert.match(must(controller.availability().reason), /idle/);
});

test('interrupted:false spends the activity; only a different activity re-enables Stop', async () => {
  const { sent, controller, state, answer } = stopHarness();
  const pending = controller.request();
  answer().resolve({ ok: true, interrupted: false });
  await pending;
  assert.match(must(controller.availability().reason), /already ended/);
  state({ status: 'live', canInterrupt: true, activityId: 3 });
  assert.equal(
    controller.availability().enabled,
    false,
    'stale busy state for the spent activity is ignored',
  );
  assert.equal(controller.request(), null);
  state({ status: 'live', canInterrupt: true, activityId: 4 });
  assert.equal(controller.availability().enabled, true);
  controller.request();
  assert.deepEqual(sent, [
    ['s1', 3],
    ['s1', 4],
  ]);
});

test('a failed Stop is reported and released for a retry of the same activity', async () => {
  const { sent, events, controller, answer } = stopHarness();
  const pending = controller.request();
  answer().reject(new Error('offline'));
  await pending;
  assert.equal(controller.block, null);
  assert.deepEqual(events, ['render', 'render', 'failed:offline']);
  assert.equal(controller.availability().enabled, true);
  controller.request();
  assert.deepEqual(
    sent,
    [
      ['s1', 3],
      ['s1', 3],
    ],
    'retry targets the same activity',
  );
});

test('a pending Stop never leaks into another terminal, and its late answer is not reported there', async () => {
  const { shown, events, controller, state, answer } = stopHarness();
  const pending = controller.request();
  shown.sessionId = 's2';
  state({ status: 'live', canInterrupt: false, activityId: 9 });
  assert.equal(controller.block, null, 'switching terminals drops the record');
  assert.match(must(controller.availability().reason), /idle/);
  answer().resolve({ ok: true, interrupted: false });
  await pending;
  assert.equal(controller.block, null);
  assert.deepEqual(events, ['render'], 'no focus or spent state for the terminal now shown');
  shown.sessionId = null;
  assert.deepEqual(controller.availability(), { enabled: false, reason: 'Start a terminal first' });
  assert.equal(controller.request(), null);
});

test('selections become ready once the current session’s list loads or fails, not for a stale one', async () => {
  const loads: Array<Deferred<Selection[]>> = [];
  let current = 's1';
  const selections = createSelections({
    api: {
      selections: () => {
        const d = deferred<Selection[]>();
        loads.push(d);
        return d.promise;
      },
    },
    currentSession: () => current,
    isLive: () => false,
    showError() {},
    show() {},
  });
  assert.equal(selections.ready, false);
  const stale = selections.load('s1');
  current = 's2';
  selections.reset();
  const fresh = selections.load('s2');
  loads[0].resolve([sel(1)]);
  await stale;
  assert.equal(selections.ready, false, 'an old session’s list never marks the new one ready');
  loads[1].resolve([]);
  await fresh;
  assert.equal(selections.ready, true);
  selections.reset();
  assert.equal(selections.ready, false, 'a switch waits for the next list again');
  const failing = selections.load('s2');
  loads[2].resolve(Promise.reject(new Error('offline')));
  await failing;
  assert.equal(selections.ready, true, 'a failed load stops waiting; unknown stays unlinked');
});
