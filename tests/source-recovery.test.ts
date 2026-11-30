import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { SourceManager, dockerHostPath, projectMount } from '../server/source/source-manager.ts';
import { prepareSourceLaunch } from '../server/source/source-launch.ts';
import { sourceRoutes } from '../server/http/routes/source.ts';
import { Store } from '../server/store.ts';
import { Skills } from '../server/skills.ts';
import { Sessions } from '../server/sessions.ts';
import { BrowserBridge } from '../server/browser.ts';
import { FileDrags } from '../server/file-paths.ts';
import { FileWorkspaces } from '../server/file-workspaces.ts';
import { sourceCheckSchema, sourceGuideSchema } from '../shared/source.ts';
import * as wire from '../extension/panel/wire.ts';
import type { ApiContext } from '../server/http/contracts.ts';
import type { StoredProject } from '../server/state-schema.ts';
import type { SourceCheck, SourceGuide } from '../shared/source.ts';
import type {
  SourceActionResult,
  SourceChangeAction,
  SourceChangeArgs,
  SourceContainer,
  SourceInspection,
} from '../extension/panel/types.ts';

type Inspection = Awaited<ReturnType<SourceManager['inspectProject']>>;
type DockerResult = Awaited<ReturnType<SourceManager['docker']>>;

// What inspectProject reports for a Webpack project whose adapter is prepared outside the project.
function inspection(state: 'not-configured' | 'needs-repair' | 'enabled'): Inspection {
  return {
    status: 'ready',
    bundler: 'webpack',
    config: 'vue.config.cjs',
    configChanged: false,
    changes: ['Project files and Git remain unchanged.'],
    scripts: [],
    docker: { containers: [] },
    linking: { state },
    local: { running: false },
    terminal: null,
  };
}

// The real route context around one stored project. Nothing here opens a picker, a terminal or
// Chrome; the storage directory is the caller's temporary one.
function routeContext(storage: string, source: SourceManager, project: StoredProject) {
  const store = new Store(storage);
  store.data.projects.push(project);
  const skills = new Skills(storage);
  const sessions = new Sessions({
    store,
    skills,
    mcpPath: join(storage, 'mcp.ts'),
    connectionPath: join(storage, 'connection.json'),
  });
  const pickNothing: ApiContext['pick'] = async () => [];
  const context: ApiContext = {
    store,
    skills,
    sessions,
    browser: new BrowserBridge({ storage, sessions }),
    source,
    fileDrags: new FileDrags(),
    workspaces: new FileWorkspaces(storage),
    storage,
    pick: pickNothing,
    pickFiles: pickNothing,
    assertPanelTab() {},
    projectsChanged() {},
    bootstrap: async () => ({}),
    invalidateProviders() {},
    close: async () => {},
  };
  return {
    route: sourceRoutes(context)['/api/source'],
    dispose() {
      context.fileDrags.close();
      sessions.dispose();
    },
  };
}

// A real, unconnected HTTP response. Only the final write is observed so a test can read the body.
function captureResponse() {
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  let body = '';
  response.end = (chunk?: unknown) => {
    if (typeof chunk === 'string') body = chunk;
    return response;
  };
  return { response, body: () => body };
}

test('source inspections from multiple panels share in-flight work, never stale results', async () => {
  const manager = new SourceManager();
  const pending: { resolve: (value: Inspection) => void; reject: (error: Error) => void }[] = [];
  let calls = 0;
  manager.inspectProject = async () => {
    calls++;
    return new Promise<Inspection>((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  };
  const a = manager.inspect('/project'),
    b = manager.inspect('/project');
  assert.equal(calls, 1);
  assert.equal(a, b);
  pending[0].resolve(inspection('needs-repair'));
  await a;
  assert.equal(manager.inspections.size, 0);
  const next = manager.inspect('/project');
  pending[1].resolve(inspection('enabled'));
  assert.equal((await next).linking?.state, 'enabled');
  assert.equal(calls, 2);
  const failed = manager.inspect('/project');
  pending[2].reject(new Error('Docker unavailable'));
  await assert.rejects(failed, /Docker unavailable/);
  assert.equal(manager.inspections.size, 0);
});

test('confirmed source changes invalidate earlier shared checks, including failed startup', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-recovery-routes-'));
  try {
    for (const action of ['docker', 'local', 'stop'] as const) {
      for (const failed of [false, true]) {
        const manager = new SourceManager({ storage }),
          pending: ((value: Inspection) => void)[] = [],
          project: StoredProject = {
            id: 'fixture',
            name: 'fixture',
            kind: 'project',
            path: '/project',
          };
        manager.inspectProject = () =>
          new Promise<Inspection>((resolve) => {
            pending.push(resolve);
          });
        let mutations = 0;
        const change = async () => {
          mutations++;
          if (failed) throw new Error('Startup failed');
          return { status: 'changed', message: 'changed' };
        };
        if (action === 'docker') manager.activateDocker = change;
        else if (action === 'stop') manager.stopLocal = change;
        else
          manager.startLocal = async () => ({
            ...(await change()),
            local: manager.localStatus(project.path),
          });
        const api = routeContext(storage, manager, project);
        try {
          const { response } = captureResponse();
          const older = manager.inspect(project.path);
          const unrelated = manager.inspect('/other-project');
          const request = {
            projectId: project.id,
            action,
            container: 'fixture',
            manager: 'npm',
            script: 'dev',
            hash: 'fixture',
          };
          await assert.rejects(api.route(request, response), /Confirm/);
          assert.equal(mutations, 0, 'no change without confirmation');
          assert.equal(
            manager.inspect(project.path),
            older,
            'unconfirmed action does not invalidate',
          );
          const changed = api.route({ ...request, confirm: true }, response);
          if (failed) await assert.rejects(changed, /Startup failed/);
          else await changed;
          assert.equal(mutations, 1);
          const fresh = manager.inspect(project.path);
          assert.notEqual(fresh, older, 'post-change checks cannot share pre-change work');
          assert.equal(pending.length, 3);
          pending[0](inspection('not-configured'));
          await older;
          assert.equal(manager.inspect(project.path), fresh, 'old cleanup keeps the newer check');
          assert.equal(
            manager.inspect('/other-project'),
            unrelated,
            'other projects are untouched',
          );
          pending[2](inspection('enabled'));
          assert.equal((await fresh).linking?.state, 'enabled');
          pending[1](inspection('not-configured'));
          await unrelated;
          assert.equal(manager.inspections.size, 0);
        } finally {
          api.dispose();
        }
      }
    }
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
});

test('the UI post-action check does not reuse a pre-action backend inspection', async () => {
  const { createSource } = await import('../extension/panel/stores/source.ts');
  const { createConfirm } = await import('../extension/panel/stores/confirm.ts');
  const { createFeedback } = await import('../extension/panel/stores/feedback.ts');
  const storage = await mkdtemp(join(tmpdir(), 'piko-recovery-ui-'));
  const manager = new SourceManager({ storage }),
    pending: ((value: Inspection) => void)[] = [],
    project: StoredProject = { id: 'fixture', name: 'fixture', path: '/project', kind: 'project' },
    container: SourceContainer = { id: 'container', name: 'fixture', attached: false };
  manager.inspectProject = () =>
    new Promise<Inspection>((resolve) => {
      pending.push(resolve);
    });
  manager.activateDocker = async () => ({ status: 'starting', message: 'Adapter attached' });
  const api = routeContext(storage, manager, project);
  // The panel's own request contract, served by the route instead of fetch.
  function source(projectId: string, action: 'guide'): Promise<SourceGuide>;
  function source(projectId: string, action: 'check'): Promise<SourceCheck>;
  function source(projectId: string, action: 'inspect'): Promise<SourceInspection>;
  function source(
    projectId: string,
    action: SourceChangeAction,
    args: SourceChangeArgs,
  ): Promise<SourceActionResult>;
  async function source(
    projectId: string,
    action: 'guide' | 'check' | 'inspect' | SourceChangeAction,
    args?: SourceChangeArgs,
  ) {
    const { response, body } = captureResponse();
    await api.route({ projectId, action, ...args }, response);
    const result: unknown = JSON.parse(body());
    if (action === 'guide') return sourceGuideSchema.parse(result);
    if (action === 'check') return sourceCheckSchema.parse(result);
    return action === 'inspect' ? wire.inspection.parse(result) : wire.change.parse(result);
  }
  const confirm = createConfirm(),
    feedback = createFeedback();
  const ui = createSource({ api: { source }, confirm, feedback });
  try {
    const before = ui.inspect(project.id);
    const activated = ui.activateDocker(project, container);
    confirm.settle(true);
    await activated;
    assert.equal(pending.length, 2, 'the post-action request started fresh on the backend');
    pending[0](inspection('not-configured'));
    await before;
    assert.equal(ui.status(project)?.kind, 'checking', 'the obsolete UI response was ignored');
    pending[1](inspection('enabled'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ui.status(project)?.kind, 'pending');
    assert.equal(ui.status(project)?.text, 'adapter attached · verify');
  } finally {
    ui.dispose();
    confirm.dispose();
    feedback.dispose();
    api.dispose();
    await rm(storage, { recursive: true, force: true });
  }
});

test('Docker Desktop VM prefixes resolve only to existing macOS host paths', async () => {
  const home = homedir();
  if (home.startsWith('/Users/')) {
    const mapped = await dockerHostPath('/host_mnt' + home, 'darwin');
    assert.equal(mapped, await dockerHostPath(home));
    assert.equal(
      projectMount(home + '/project', [{ Type: 'bind', Source: mapped, Destination: '/work' }])
        ?.projectDirectory,
      '/work/project',
    );
    assert.equal(await dockerHostPath('/host_mnt' + home, 'linux'), '/host_mnt' + home);
  }
  assert.equal(
    await dockerHostPath('/host_mnt/Users/nonexistent-piko-test/path', 'darwin'),
    '/host_mnt/Users/nonexistent-piko-test/path',
  );
  assert.equal(
    projectMount('/Users/example/repo-other', [
      { Type: 'bind', Source: '/Users/example/repo', Destination: '/work' },
    ]),
    null,
  );
});
test('persisted intent distinguishes stopped, missing adapter and attached without restarting Docker', async () => {
  const base = await mkdtemp(join(tmpdir(), 'piko-recovery-')),
    root = join(base, 'project'),
    storage = join(base, 'state'),
    compose = join(base, 'compose.yml');
  try {
    await mkdir(root);
    await mkdir(storage);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { vue: '2.7', '@vue/cli-service': '5' } }),
    );
    await writeFile(join(root, 'vue.config.cjs'), 'module.exports = {};');
    await writeFile(compose, 'services: {}');
    const manager = new SourceManager({ storage }),
      launch = await prepareSourceLaunch(root, storage);
    const target: DockerResult['containers'][number] = {
      id: 'b'.repeat(64),
      name: 'test-fe',
      mount: { source: root, destination: '/app', projectDirectory: '/app' },
      attached: false,
      compose: { project: 'test', service: 'fe', directory: base, files: [compose] },
    };
    const connection: DockerResult = {
      binary: '/docker',
      endpoint: 'unix:///local.sock',
      env: {},
      containers: [target],
    };
    manager.docker = async () => connection;
    await manager.saveIntent(launch, { enabled: true, project: 'test', service: 'fe' });
    let calls = 0;
    manager.activateDocker = async () => {
      calls++;
      return { status: 'starting', message: 'Unexpected restart.' };
    };
    assert.equal((await manager.inspect(root)).linking?.state, 'needs-repair');
    const restarted = new SourceManager({ storage });
    restarted.docker = manager.docker;
    restarted.activateDocker = manager.activateDocker;
    assert.equal((await restarted.inspect(root)).linking?.state, 'needs-repair');
    target.attached = true;
    assert.equal((await restarted.inspect(root)).linking?.state, 'enabled');
    connection.containers = [];
    assert.equal((await restarted.inspect(root)).linking?.state, 'stopped');
    restarted.docker = async () => {
      throw new Error('Docker unavailable');
    };
    assert.equal((await restarted.inspect(root)).linking?.state, 'unavailable');
    await manager.saveIntent(launch, { enabled: false });
    assert.equal((await restarted.inspect(root)).linking?.state, 'not-configured');
    assert.equal(calls, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
