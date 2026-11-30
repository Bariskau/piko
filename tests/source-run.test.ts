import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { parseSourceRun, sourceRunPlan } from '../server/source/source-run.ts';
import { sourceGuide } from '../server/source/source-guide.ts';
import { checkSourcePage } from '../server/source/source-check.ts';
import { createRequire } from 'node:module';
const exec = promisify(execFile),
  require = createRequire(import.meta.url);
const runtime = require('../build/source-adapter/source-runtime.cjs');
const cli = fileURLToPath(new URL('../cli/piko.ts', import.meta.url));

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'piko-source-run-'));
  let root = join(base, "project space's"),
    storage = join(base, 'state');
  await mkdir(root);
  root = await realpath(root);
  await mkdir(storage);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      dependencies: { vite: '8', react: '19' },
      scripts: { dev: 'vite' },
      packageManager: 'pnpm@10',
    }),
  );
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, root, storage };
}

test('source run requires explicit separator, preserves argv and validates only wrapper options', () => {
  assert.deepEqual(
    parseSourceRun(
      [
        'source',
        'run',
        '--project',
        'app',
        '--bundler',
        'vite',
        '--',
        'npm',
        'run',
        'dev',
        '--',
        '--host',
        'a b',
      ],
      '/tmp',
    ),
    {
      root: '/tmp/app',
      options: { bundler: 'vite' },
      command: ['npm', 'run', 'dev', '--', '--host', 'a b'],
    },
  );
  for (const args of [
    ['source', 'run', 'npm', 'run', 'dev'],
    ['source', 'run', '--'],
    ['source', 'run', '--bundler', 'invalid name', '--', 'npm'],
    ['source', 'run', '--unknown', 'x', '--', 'npm'],
  ])
    assert.throws(() => parseSourceRun(args));
});

test('source run executes foreground command unchanged, preserves env/options and command exit status', async (t) => {
  const f = await fixture(t);
  const options = await sourceRunPlan(
    ['source', 'run', '--', process.execPath, '-e', 'console.log(1)'],
    {
      cwd: f.root,
      storage: f.storage,
      env: {
        ...process.env,
        NODE_OPTIONS: '--stack-trace-limit=23',
        PIKO_SOURCE_CONFIG: '/wrong/config',
      },
    },
  );
  assert.match(options.env.NODE_OPTIONS ?? '', /--stack-trace-limit=23 --require/);
  assert.equal(options.env.PIKO_SOURCE_CONFIG, undefined);
  const code =
    'console.log(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),custom:process.env.PIKO_TEST_VALUE,limit:Error.stackTraceLimit}));process.exitCode=7;';
  const result = await exec(
    process.execPath,
    [
      cli,
      'source',
      'run',
      '--',
      process.execPath,
      '-e',
      code,
      '--',
      'a b',
      ';touch NOT_EXECUTED',
      '$(echo NO)',
    ],
    {
      cwd: f.root,
      env: {
        ...process.env,
        PIKO_NEXT_STORAGE: f.storage,
        PIKO_TEST_VALUE: 'kept',
        NODE_OPTIONS: '--stack-trace-limit=23',
      },
    },
  ).catch((e) => e);
  assert.equal(result.code, 7);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ['a b', ';touch NOT_EXECUTED', '$(echo NO)'],
    cwd: f.root,
    custom: 'kept',
    limit: 23,
  });
  assert.deepEqual((await readdir(f.root)).sort(), ['package.json']);
  assert.match(result.stderr, /Verify Source Link/);
  await assert.rejects(
    () =>
      sourceRunPlan(['source', 'run', '--', 'piko-missing-test-command'], {
        cwd: f.root,
        storage: f.storage,
      }),
    /Command not found/,
  );
});

test('run guides are read-only, use project manager/scripts and provide real safely quoted CLI', async (t) => {
  const f = await fixture(t);
  const before = await readdir(f.storage);
  const guide = await sourceGuide(f.root);
  assert.equal(guide.framework, 'react');
  assert.equal(guide.bundler, 'vite');
  assert.equal(guide.commands[0].usual, "pnpm run 'dev'");
  assert.match(guide.commands[0].command, /source run -- pnpm run/);
  assert.ok(guide.commands[0].command.includes(cli));
  assert.deepEqual(await readdir(f.storage), before);
  assert.deepEqual(await readdir(f.root), ['package.json']);
});

test('JSX/TSX transform maps only host nodes to original offsets and ignores dependencies/outside root', async (t) => {
  const f = await fixture(t);
  const source = 'const x = <><Button/><div><span>Hello</span></div></>;',
    file = join(f.root, 'App.jsx');
  await writeFile(file, source);
  const result = runtime.transformSource(source, file, f.root);
  assert.equal((result.code.match(/data-piko-source=/g) || []).length, 2);
  assert.match(result.code, /<Button\/>/);
  const marker = JSON.parse(decodeURIComponent(result.code.match(/data-piko-source="([^"]+)"/)[1]));
  assert.equal(marker.column, source.indexOf('<div>') + 1);
  assert.equal(marker.hash, runtime.hash(source));
  const outside = join(f.base, 'outside.jsx');
  await writeFile(outside, source);
  assert.equal(runtime.transformSource(source, outside, f.root), null);
  await mkdir(join(f.root, 'node_modules'));
  const dep = join(f.root, 'node_modules', 'Dep.jsx');
  await writeFile(dep, source);
  assert.equal(runtime.transformSource(source, dep, f.root), null);
  const tsx = join(f.root, 'App.tsx');
  const typed = 'const value: number=1; export const App=()=> <button>{value}</button>;';
  await writeFile(tsx, typed);
  assert.match(runtime.transformSource(typed, tsx, f.root).code, /data-piko-source/);
});

test('page check validates current project/file hash, rejects stale/foreign markers and page races without writes', async (t) => {
  const f = await fixture(t),
    file = join(f.root, 'App.jsx'),
    source = 'export const App=()=> <button>Save</button>;';
  await writeFile(file, source);
  const transformed = runtime.transformSource(source, file, f.root);
  const marker = transformed.code.match(/data-piko-source="([^"]+)"/)[1];
  const tab = { url: 'http://localhost:5173/', boundOrigin: 'http://localhost:5173' };
  let snapshot = { documentId: 'doc', revision: 0, readyState: 'complete', markers: [marker] };
  const browser = {
    peer: {},
    tabs: new Map([[7, tab]]),
    callTab: async () => structuredClone(snapshot),
  };
  assert.equal((await checkSourcePage(browser, f.root, 7)).state, 'connected');
  await writeFile(file, source + '\n');
  assert.equal((await checkSourcePage(browser, f.root, 7)).state, 'missing');
  await writeFile(file, source);
  const foreign = JSON.parse(decodeURIComponent(marker));
  foreign.project = 'f'.repeat(20);
  snapshot.markers = [encodeURIComponent(JSON.stringify(foreign))];
  assert.match((await checkSourcePage(browser, f.root, 7)).message, /different project/);
  snapshot.markers = [marker];
  let calls = 0;
  browser.callTab = async () => ({ ...snapshot, revision: calls++ });
  assert.equal((await checkSourcePage(browser, f.root, 7)).state, 'unavailable');
  assert.equal((await checkSourcePage(browser, f.root, 8)).state, 'unavailable');
  assert.deepEqual(await readdir(f.storage), []);
  assert.equal(await readFile(file, 'utf8'), source);
});

test(
  'foreground CLI keeps stdin and termination signals on the command process',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    const start = (code: string) =>
      spawn(process.execPath, [cli, 'source', 'run', '--', process.execPath, '-e', code], {
        cwd: f.root,
        env: { ...process.env, PIKO_NEXT_STORAGE: f.storage },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    const echo = start(
      "process.stdin.on('data',b=>process.stdout.write(b));process.stdin.on('end',()=>process.exitCode=13);",
    );
    let text = '';
    echo.stdout.on('data', (v) => (text += v));
    echo.stdin.end('literal input\n');
    const code = await new Promise((resolve, reject) => {
      echo.once('error', reject);
      echo.once('close', resolve);
    });
    assert.equal(code, 13);
    assert.equal(text, 'literal input\n');
    const live = start("console.log('READY');setInterval(()=>{},1000);");
    t.after(() => {
      if (live.exitCode === null && live.signalCode === null) live.kill('SIGKILL');
    });
    const closed = new Promise((resolve, reject) => {
      live.once('error', reject);
      live.once('close', (code, signal) => resolve({ code, signal }));
    });
    await new Promise<void>((resolve, reject) => {
      live.once('error', reject);
      live.stdout.on('data', (v) => {
        if (String(v).includes('READY')) resolve();
      });
    });
    live.kill('SIGTERM');
    assert.deepEqual(await closed, { code: null, signal: 'SIGTERM' });
  },
);

test('an arbitrary dev command can supply verified positions for its own template language', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'package.json'), '{}');
  const template = join(f.root, 'banner.custom');
  await writeFile(template, 'screen banner\n  heading Hello');
  const code = `
    const { createSourceMarker } = require(process.env.PIKO_SOURCE_ADAPTER);
    const filename = require('node:path').resolve('banner.custom');
    const content = require('node:fs').readFileSync(filename, 'utf8');
    console.log(createSourceMarker(process.cwd(), filename, content)(2, 3, 'h1'));
  `;
  const { stdout } = await exec(
    process.execPath,
    [cli, 'source', 'run', '--bundler', 'custom', '--', process.execPath, '-e', code],
    { cwd: f.root, env: { ...process.env, PIKO_NEXT_STORAGE: f.storage } },
  );
  const tab = { url: 'http://localhost:1234', boundOrigin: 'http://localhost:1234' };
  const browser = {
    peer: {},
    tabs: new Map([[4, tab]]),
    callTab: async () => ({
      readyState: 'complete',
      documentId: 'document',
      revision: 0,
      markers: [stdout.trim()],
    }),
  };
  assert.equal((await checkSourcePage(browser, f.root, 4)).state, 'connected');
  await writeFile(template, 'screen banner\n  heading Changed');
  assert.equal((await checkSourcePage(browser, f.root, 4)).state, 'missing');
  assert.deepEqual(await readdir(f.storage), []);
});
