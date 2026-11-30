import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse, stringify } from 'yaml';
import { prepareSourceLaunch, sourceEnvironment } from '../server/source/source-launch.ts';
import { SourceManager } from '../server/source/source-manager.ts';
const exec = promisify(execFile);
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'piko-external-test-')),
    root = join(base, 'project'),
    storage = join(base, 'state');
  await mkdir(root);
  await mkdir(storage);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      dependencies: { vue: '2.7', '@vue/cli-service': '5' },
      scripts: { serve: 'vue-cli-service serve' },
    }),
  );
  await writeFile(
    join(root, 'vue.config.cjs'),
    'module.exports = {configureWebpack: {name: "original"}};',
  );
  await writeFile(join(root, 'App.vue'), '<template>\n <button>Hello</button>\n</template>');
  return { base, root, storage };
}
test('external preload instruments a real Node process without changing Git or original config', async () => {
  const f = await fixture();
  try {
    await exec('git', ['init', '-q'], { cwd: f.root });
    await exec('git', ['add', '.'], { cwd: f.root });
    const before = (
      await exec('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: f.root })
    ).stdout;
    const launch = await prepareSourceLaunch(f.root, f.storage);
    const js = `const c=require('./vue.config.cjs'); const w=c.configureWebpack({}); const compiler={options:{mode:'development',module:{rules:[]}}};w.plugins[0].apply(compiler);const rule=compiler.options.module.rules[0];const r=require(${JSON.stringify(join(launch.folder, 'source-runtime.cjs'))}); const fs=require('fs'),path=require('path');const out=r.transformVue(fs.readFileSync('App.vue','utf8'),path.resolve('App.vue'),rule.use[0].options.root,rule.use[0].options.projectId);console.log(JSON.stringify({name:w.name,code:out.code}));`;
    const output = JSON.parse(
      (
        await exec(process.execPath, ['-e', js], {
          cwd: f.root,
          env: sourceEnvironment(launch, { ...process.env, NODE_ENV: 'development' }),
        })
      ).stdout,
    );
    assert.equal(output.name, 'original');
    assert.match(output.code, /data-piko-source/);
    const production = await exec(
      process.execPath,
      ['-e', "console.log(typeof require('./vue.config.cjs').configureWebpack)"],
      { cwd: f.root, env: sourceEnvironment(launch, { ...process.env, NODE_ENV: 'production' }) },
    );
    assert.equal(production.stdout.trim(), 'object');
    assert.equal(
      (await exec('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: f.root }))
        .stdout,
      before,
    );
    assert.equal(
      await readFile(join(f.root, 'vue.config.cjs'), 'utf8'),
      'module.exports = {configureWebpack: {name: "original"}};',
    );
    await assert.rejects(prepareSourceLaunch(f.root, join(f.root, 'state')), /outside/);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});
test('Docker activation/revert uses external override and recreates only reviewed service', async () => {
  const f = await fixture(),
    id = 'a'.repeat(64),
    calls: string[][] = [];
  const compose = join(f.base, 'compose.yml');
  const nodeOptions = '--max-old-space-size=2048';
  let files = [compose],
    runtimeMounts: { Type: string; Source: string; Destination: string }[] = [],
    environment: string[] = [];
  const manager = new SourceManager({
    storage: f.storage,
    findExecutable: async () => '/docker',
    exec: async (_file, args) => {
      calls.push(args);
      if (args[0] === 'context')
        return {
          stdout: JSON.stringify([{ Endpoints: { docker: { Host: 'unix:///local.sock' } } }]),
        };
      if (args.includes('ps')) return { stdout: id };
      if (args.includes('inspect'))
        return {
          stdout: [
            id,
            '/test-fe',
            [{ Type: 'bind', Source: f.root, Destination: '/app' }, ...runtimeMounts],
            {
              'com.docker.compose.service': 'fe',
              'com.docker.compose.project': 'test',
              'com.docker.compose.project.working_dir': f.base,
              'com.docker.compose.project.config_files': files.join(','),
            },
            environment,
          ]
            .map((v) => JSON.stringify(v))
            .join('\t'),
        };
      if (args.includes('--format'))
        return {
          stdout: JSON.stringify({
            services: { fe: { environment: { NODE_OPTIONS: nodeOptions } } },
          }),
        };
      return { stdout: '' };
    },
  });
  try {
    await writeFile(compose, 'services: {}');
    await manager.activateDocker(f.root, id);
    const up = calls.at(-1);
    assert.ok(up, 'Compose was invoked');
    assert.deepEqual(up.slice(-8), [
      'up',
      '-d',
      '--no-deps',
      '--no-build',
      '--pull',
      'never',
      '--force-recreate',
      'fe',
    ]);
    const override = up[up.lastIndexOf('-f') + 1],
      config = parse(await readFile(override, 'utf8'));
    assert.equal(config.services.fe.environment.PIKO_SOURCE_ROOT, '/app');
    assert.match(
      config.services.fe.environment.NODE_OPTIONS,
      /^--max-old-space-size=2048 --require/,
    );
    assert.equal(config.services.fe.volumes[0].read_only, true);
    assert.ok(!override.startsWith(f.root + '/'));
    const launch = await prepareSourceLaunch(f.root, f.storage),
      intent = await manager.readIntent(launch);
    assert.ok(intent, 'activation persisted an intent');
    assert.equal(intent.enabled, true);
    // Recurring restart consent is not part of the intent contract; it must never be stored.
    const stored: Record<string, unknown> = intent;
    assert.equal(stored.autoRestore, undefined);
    // Labels alone are insufficient; both runtime mount and preload must exist.
    files = [compose, override];
    assert.equal((await manager.docker(f.root)).containers[0].attached, false);
    runtimeMounts = [
      { Type: 'bind', Source: launch.folder, Destination: config.services.fe.volumes[0].target },
    ];
    assert.equal((await manager.docker(f.root)).containers[0].attached, false);
    environment = Object.entries(config.services.fe.environment).map(
      ([key, value]) => `${key}=${value}`,
    );
    assert.equal((await manager.docker(f.root)).containers[0].attached, true);
    files = [compose, override];
    await manager.activateDocker(f.root, id, true);
    assert.equal(calls.at(-1)?.includes(override), false);
    assert.equal((await manager.readIntent(launch))?.enabled, false);
    assert.equal(await readFile(compose, 'utf8'), 'services: {}');
    await assert.rejects(manager.activateDocker(f.root, 'b'.repeat(64)), /changed or stopped/);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});
test('external ESM Webpack wrapper preserves relative imports, functions and production exclusion', async () => {
  const f = await fixture();
  try {
    await unlink(join(f.root, 'vue.config.cjs'));
    await writeFile(
      join(f.root, 'package.json'),
      JSON.stringify({
        type: 'module',
        dependencies: { vue: '3', webpack: '5' },
        scripts: { dev: 'webpack serve' },
      }),
    );
    await writeFile(join(f.root, 'neighbor.mjs'), 'export default "original";');
    await writeFile(
      join(f.root, 'webpack.config.mjs'),
      "import name from './neighbor.mjs'; export default async (env,argv)=>({name,mode:argv.mode});",
    );
    const launch = await prepareSourceLaunch(f.root, f.storage);
    const output = await exec(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(join(launch.folder, 'webpack.config.cjs'))}).then(async fn=>{const c=await fn({},{mode:'production'});const compiler={options:{mode:c.mode,module:{rules:[]}}};c.plugins[0].apply(compiler);console.log(JSON.stringify({name:c.name,rules:compiler.options.module.rules.length}));});`,
      ],
      { cwd: f.root },
    );
    assert.deepEqual(JSON.parse(output.stdout), { name: 'original', rules: 0 });
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test('migration excludes only a verified old Piko override and preserves the original service', async () => {
  const f = await fixture(),
    legacyStorage = join(f.base, 'old-Piko'),
    calls: string[][] = [];
  try {
    const old = await prepareSourceLaunch(f.root, legacyStorage),
      next = await prepareSourceLaunch(f.root, f.storage);
    const target = '/piko-source-' + old.projectId,
      override = join(old.folder, 'compose.piko.json'),
      compose = join(f.base, 'compose.yml');
    const original = {
      image: 'node:22',
      command: 'npm run serve',
      environment: { NODE_OPTIONS: '--max-old-space-size=4096', EXAMPLE: 'keep' },
      volumes: [{ type: 'bind', source: f.root, target: '/app' }],
    };
    await writeFile(compose, stringify({ services: { fe: original } }));
    // The override an older Piko generated; `ports` stands in for a later manual edit.
    const oldService: {
      environment: { NODE_OPTIONS: string; PIKO_SOURCE_ROOT: string };
      volumes: { type: string; source: string; target: string; read_only: boolean }[];
      ports?: string[];
    } = {
      environment: {
        NODE_OPTIONS: `--max-old-space-size=2048 --require "${target}/register.cjs"`,
        PIKO_SOURCE_ROOT: '/app',
      },
      volumes: [{ type: 'bind', source: old.folder, target, read_only: true }],
    };
    const oldConfig = { services: { fe: oldService } };
    await writeFile(override, stringify(oldConfig));
    const before = await readFile(override, 'utf8');
    const id = 'c'.repeat(64),
      match = {
        id,
        name: 'test-fe',
        mount: { source: f.root, destination: '/app', projectDirectory: '/app' },
        attached: false,
        compose: { service: 'fe', project: 'test', directory: f.base, files: [compose, override] },
      };
    const manager = new SourceManager({
      storage: f.storage,
      legacyStorage,
      exec: async (_bin, args) => {
        calls.push(args);
        if (args.includes('--format'))
          return { stdout: JSON.stringify({ services: { fe: original } }) };
        return { stdout: '' };
      },
    });
    manager.docker = async () => ({
      binary: '/docker',
      endpoint: 'unix:///local.sock',
      env: {},
      containers: [match],
    });
    await manager.activateDocker(f.root, id);
    const up = calls.at(-1);
    assert.ok(up, 'Compose was invoked');
    assert.ok(up.includes(compose));
    assert.equal(up.includes(override), false);
    assert.deepEqual(up.slice(-8), [
      'up',
      '-d',
      '--no-deps',
      '--no-build',
      '--pull',
      'never',
      '--force-recreate',
      'fe',
    ]);
    const current = join(next.folder, 'compose.piko.json'),
      generated = parse(await readFile(current, 'utf8'));
    assert.equal(
      generated.services.fe.environment.NODE_OPTIONS,
      `--max-old-space-size=4096 --require "${target}/register.cjs"`,
    );
    assert.equal(generated.services.fe.volumes[0].source, next.folder);
    assert.equal(await readFile(override, 'utf8'), before, 'old override retained for recovery');
    assert.deepEqual(parse(await readFile(compose, 'utf8')).services.fe, original);
    match.compose.files = [compose, current];
    calls.length = 0;
    await manager.activateDocker(f.root, id);
    assert.equal(
      calls.at(-1)?.filter((v) => v === current).length,
      1,
      'repeat activation never stacks overrides',
    );
    match.compose.files = [compose, override];
    oldConfig.services.fe.ports = ['1234:1234'];
    await writeFile(override, stringify(oldConfig));
    calls.length = 0;
    await assert.rejects(manager.activateDocker(f.root, id), /custom changes/);
    assert.equal(calls.length, 0, 'custom changes never silently discarded or restarted');
    delete oldConfig.services.fe.ports;
    await writeFile(override, stringify(oldConfig));
    await writeFile(
      join(old.folder, 'launch.json'),
      JSON.stringify({ ...old, root: '/some/other/project' }),
    );
    await assert.rejects(manager.activateDocker(f.root, id), /another project/);
    // Same filename in an unrelated directory is still part of the original
    // service and must retain the target-mount collision guard.
    const foreign = join(f.base, 'compose.piko.json');
    await writeFile(foreign, before);
    match.compose.files = [compose, foreign];
    assert.deepEqual(await manager.originalComposeFiles(match, next), [compose, foreign]);
    manager.exec = async (_bin, args) => {
      calls.push(args);
      return {
        stdout: JSON.stringify({
          services: { fe: { ...original, volumes: [...original.volumes, { target }] } },
        }),
      };
    };
    calls.length = 0;
    await assert.rejects(manager.activateDocker(f.root, id), /mount conflicts/);
    assert.ok(!calls.some((args) => args.includes('up')));
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});
