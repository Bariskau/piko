import test from 'node:test';
import assert from 'node:assert/strict';
import { flush } from './support/dom.ts';
import { fakeSource, inspection, must } from './support/panel-fixtures.ts';
import type { SourceReply } from './support/panel-fixtures.ts';
import type {
  Bootstrap,
  Project,
  SourceInspection,
  SourceLinkingState,
} from '../extension/panel/types.ts';

const { nextTick } = await import('vue');
const { createSource } = await import('../extension/panel/stores/source.ts');
const { createConfirm } = await import('../extension/panel/stores/confirm.ts');
const { createFeedback } = await import('../extension/panel/stores/feedback.ts');
const { createMenus } = await import('../extension/panel/stores/menus.ts');
const { createOverlays } = await import('../extension/panel/stores/overlays.ts');
const { createRunner } = await import('../extension/panel/stores/runner.ts');
const { createWorkspace } = await import('../extension/panel/stores/workspace.ts');

const LOCAL: Project = { id: 'p1', name: 'site', path: '/x/site', kind: 'project' };
const OTHER: Project = { id: 'p2', name: 'shop', path: '/x/shop', kind: 'project' };
const HTML: Project = { id: 'h1', name: 'landing.html', path: '/x/landing', kind: 'html' };

// A source store wired to the real workspace and overlay stores, with inspections answered by
// hand. Only their edges are faked: the service API, the confirmation answer and the notice.
function harness({
  projectId = null,
  connection = 'connected',
}: { projectId?: string | null; connection?: 'connecting' | 'connected' | 'failed' } = {}) {
  const calls: Array<[string, string]> = [],
    pending: Array<{
      id: string;
      done: boolean;
      resolve: (reply: SourceReply) => void;
      reject: (error: Error) => void;
    }> = [];
  const boot: Bootstrap = {
    providers: [],
    settings: { defaultProvider: 'claude' },
    projects: [LOCAL, OTHER, HTML],
    sessions: [],
    browser: { connected: false },
  };
  const confirm = createConfirm();
  confirm.confirm = async () => true;
  const feedback = createFeedback();
  feedback.flash = () => {};
  const workspace = createWorkspace({
    api: {
      bootstrap: async () => boot,
      settings: async () => boot,
      pickProject: async () => null,
      removeProject: async () => undefined,
      preview: async () => ({ url: '' }),
      exportWorkspace: async () => ({ url: '' }),
    },
    // This tab remembers `projectId` as its selected project.
    storage: { get: (name) => (name === 'project' ? projectId : null), set() {} },
    runner: createRunner(feedback),
    feedback,
    confirm,
  });
  workspace.applyBoot(boot);
  workspace.state.connection = connection;
  const overlays = createOverlays({ menus: createMenus(document) });
  // Not the tab a reveal asks for, so opening Settings → Projects is observable.
  overlays.state.settingsTab = 'skills';
  const source = createSource({
    api: {
      source: fakeSource((id, action) => {
        calls.push([id, action]);
        return new Promise<SourceReply>((resolve, reject) => {
          pending.push({ id, done: false, resolve, reject });
        });
      }),
    },
    confirm,
    feedback,
    workspace,
    overlays,
  });
  const waiting = (id: string) =>
    must(
      pending.find((p) => p.id === id && !p.done),
      'no request is waiting for ' + id,
    );
  const answer = async (id: string, data: SourceReply) => {
    const p = waiting(id);
    p.resolve(data);
    p.done = true;
    await flush();
  };
  const fail = async (id: string, message: string) => {
    const p = waiting(id);
    p.done = true;
    p.reject(new Error(message));
    await flush();
  };
  // The top-bar badge of a project that must have one.
  const status = (p: Project) => must(source.status(p), 'no source badge for ' + p.name);
  return {
    source,
    state: workspace.state,
    workspace,
    overlays,
    calls,
    pending,
    answer,
    fail,
    status,
  };
}
const inspected = (calls: Array<[string, string]>) =>
  calls.filter(([, action]) => action === 'inspect').map(([id]) => id);
const linked = (state: SourceLinkingState, extra: Partial<SourceInspection> = {}) =>
  inspection({ linking: { state }, ...extra });

test('no badge without a project or for an imported HTML copy; HTML copies are never inspected', async () => {
  const t = harness();
  await nextTick();
  assert.equal(t.source.status(t.workspace.project.value), null);
  t.state.projectId = 'h1';
  await nextTick();
  assert.equal(t.source.status(t.workspace.project.value), null);
  assert.deepEqual(inspected(t.calls), []);
  t.source.revealSource(HTML);
  assert.equal(t.overlays.state.current, null, 'nothing to reveal for an HTML copy');
  t.source.dispose();
});

test('every backend state maps to an honest label; only a verified element would mean linked', async () => {
  // A state this panel does not know yet, as a newer service could send it: wire JSON is untyped.
  const unknownState: SourceInspection = JSON.parse(
    JSON.stringify({ ...linked('enabled'), linking: { state: 'something-new' } }),
  );
  const cases: Array<[SourceInspection, string, string, string, boolean]> = [
    [linked('not-configured'), 'not-linked', 'source not linked', 'unlink', true],
    [linked('enabled'), 'pending', 'adapter attached · verify', 'link', false],
    [inspection({ legacy: true }), 'pending', 'in-project adapter · verify', 'link', false],
    [
      linked('not-configured', { local: { running: true } }),
      'pending',
      'dev server running · verify',
      'link',
      false,
    ],
    [linked('stopped'), 'stopped', 'source container stopped', 'warning', true],
    [linked('needs-repair'), 'repair', 'source needs repair', 'error', true],
    [linked('unavailable'), 'docker-unavailable', 'Docker unavailable', 'warning', true],
    [unknownState, 'attention', 'needs attention', 'warning', true],
  ];
  for (const [data, kind, text, icon, attention] of cases) {
    const t = harness({ projectId: 'p1' });
    await nextTick();
    await t.answer('p1', data);
    const s = t.status(LOCAL);
    assert.deepEqual([s.kind, s.text, s.icon, !!s.attention], [kind, text, icon, attention], kind);
    assert.doesNotMatch(
      s.text,
      /verified|(?<!not )\blinked/i,
      kind + ' label never claims a verified link',
    );
    const title = must(s.title, kind + ' badge has no tooltip');
    if (kind === 'pending') assert.match(title, /not verified yet/);
    assert.match(title, /Source Link settings/);
    if (kind === 'pending') assert.match(title, /Refresh your app page.*pick an element/);
    t.source.dispose();
  }
});

test('checking and a failed check are never shown as not linked; a recheck keeps the last answer', async () => {
  const t = harness({ projectId: 'p1' });
  await nextTick();
  assert.equal(t.status(LOCAL).kind, 'checking');
  await t.fail('p1', 'Piko could not inspect the project');
  const failed = t.status(LOCAL);
  assert.equal(failed.kind, 'unavailable');
  assert.match(must(failed.title), /could not inspect/);
  t.source.inspect('p1');
  await t.answer('p1', linked('not-configured'));
  assert.equal(t.status(LOCAL).kind, 'not-linked');
  t.source.inspect('p1');
  assert.equal(t.status(LOCAL).kind, 'not-linked', 'stable while rechecking');
  t.source.dispose();
});

test('a failed recheck shows the status as unavailable, not the older answer; a retry restores it', async () => {
  const cases: Array<[SourceInspection, string, string]> = [
    [linked('enabled'), 'pending', 'adapter attached · verify'],
    [linked('not-configured'), 'not-linked', 'source not linked'],
  ];
  for (const [data, kind, text] of cases) {
    const t = harness({ projectId: 'p1' });
    await nextTick();
    await t.answer('p1', data);
    assert.equal(t.status(LOCAL).kind, kind);
    t.source.inspect('p1');
    assert.equal(t.status(LOCAL).kind, kind, kind + ' stays while rechecking');
    assert.equal(t.source.summary(LOCAL).text, text, kind + ' card stays while rechecking');
    await t.fail('p1', 'offline');
    const s = t.status(LOCAL);
    assert.deepEqual(
      [s.kind, s.short, s.cls, !!s.attention],
      ['unavailable', 'unknown', 'err', true],
    );
    const title = must(s.title, 'the unavailable badge has no tooltip');
    assert.match(title, /unavailable: offline\. Last known: /);
    assert.ok(title.includes(text), kind + ' last known answer is kept in the tooltip');
    assert.deepEqual(
      [t.source.summary(LOCAL).text, !!t.source.summary(LOCAL).attention],
      ['status unavailable', true],
      kind + ' card says unavailable too',
    );
    t.source.inspect('p1');
    await t.answer('p1', data);
    assert.equal(t.status(LOCAL).kind, kind, kind + ' restored by a successful retry');
    assert.equal(t.source.summary(LOCAL).text, text);
    t.source.dispose();
  }
});

test('a successful startup change always rechecks, even with an older check still in flight', async () => {
  const t = harness({ projectId: 'p1' });
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1'], 'the older check is still in flight');
  const done = t.source.startLocal(LOCAL, { name: 'dev', command: 'vite', hash: 'h' }, 'npm');
  await flush();
  assert.deepEqual(
    t.calls.map(([, action]) => action),
    ['inspect', 'local'],
  );
  t.pending[1].done = true;
  t.pending[1].resolve({ message: 'started' });
  await done;
  assert.deepEqual(
    t.calls.map(([, action]) => action),
    ['inspect', 'local', 'inspect'],
    'a fresh check after the action, not deduplicated into the older one',
  );
  t.pending[0].done = true;
  t.pending[0].resolve(linked('not-configured'));
  await flush();
  assert.equal(
    t.status(LOCAL).kind,
    'checking',
    'the older answer from before the change is dropped',
  );
  await t.answer('p1', linked('enabled'));
  assert.equal(t.status(LOCAL).kind, 'pending', 'the fresh answer is shown');
  assert.equal(inspected(t.calls).length, 2, 'no further checks');
  t.source.dispose();
});

test('the selected project is inspected on selection, connection and Settings; never twice at once', async () => {
  const t = harness({ projectId: 'p1', connection: 'connecting' });
  await nextTick();
  assert.deepEqual(inspected(t.calls), [], 'not before Piko is connected');
  t.state.connection = 'connected';
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1']);
  t.overlays.openSettings('projects');
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1'], 'deduplicated while the first check runs');
  await t.answer('p1', linked('not-configured'));
  t.overlays.state.current = null;
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1'], 'closing Settings checks nothing');
  t.overlays.openSettings('projects');
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1', 'p1'], 'opening Settings rechecks');
  await t.answer('p1', linked('enabled'));
  must(t.state.boot).browser = { connected: true };
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1', 'p1', 'p1'], 'a newly bound browser rechecks');
  await t.answer('p1', linked('enabled'));
  t.state.boot = { ...must(t.state.boot) };
  await nextTick();
  assert.equal(inspected(t.calls).length, 3, 'an unrelated refresh does not recheck');
  for (let i = 0; i < 4; i++) {
    t.state.boot = JSON.parse(JSON.stringify(t.state.boot));
    await nextTick();
  }
  assert.equal(inspected(t.calls).length, 3, 'a deep-cloned, same-value boot does not recheck');
  t.state.projectId = 'h1';
  await nextTick();
  assert.equal(inspected(t.calls).length, 3, 'an HTML copy is not inspected');
  t.source.dispose();
  t.state.projectId = 'p2';
  await nextTick();
  assert.equal(inspected(t.calls).length, 3, 'nothing after dispose');
});

test('a reply for the previously selected project never becomes the new one’s status', async () => {
  const t = harness({ projectId: 'p1' });
  await nextTick();
  t.state.projectId = 'p2';
  await nextTick();
  assert.deepEqual(inspected(t.calls), ['p1', 'p2']);
  await t.answer('p1', linked('enabled'));
  assert.equal(t.status(OTHER).kind, 'checking', 'p2 still checking');
  assert.equal(t.status(LOCAL).kind, 'pending');
  await t.answer('p2', linked('not-configured'));
  assert.equal(t.status(OTHER).kind, 'not-linked');
  t.source.forget('p2');
  assert.equal(t.status(OTHER).kind, 'checking', 'a forgotten project starts over');
  t.source.dispose();
});

test('revealing a project opens Settings → Projects with its card expanded, never toggled closed', async () => {
  const t = harness({ projectId: 'p1' });
  await nextTick();
  await t.answer('p1', linked('not-configured'));
  t.source.state.expanded.add('p1');
  t.source.revealSource(LOCAL);
  assert.equal(t.source.state.expanded.has('p1'), true, 'an open card stays open');
  assert.equal(t.source.state.reveal, 'p1');
  assert.deepEqual(
    [t.overlays.state.current, t.overlays.state.settingsTab],
    ['settings', 'projects'],
  );
  t.source.revealSource(LOCAL);
  assert.equal(t.source.state.expanded.has('p1'), true, 'a second reveal does not toggle it');
  t.source.dispose();
});
