import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stringify } from 'yaml';
import { z } from 'zod';
import { Skills, validateSkills, pikoInstructions } from '../server/skills.ts';
import { createApp } from '../server/main.ts';
import { launchArguments } from '../server/cli.ts';

type Skill = Parameters<Skills['save']>[0];
const skill = (id: string, extra: Partial<Skill> = {}) => ({
  id,
  name: id,
  enabled: true,
  instructions: 'Instructions for ' + id,
  ...extra,
});
const catalog = (skills: Skill[]) => stringify({ version: 1, skills });
// HTTP responses are external JSON: check the fields the assertions read.
const listedSkills = z.array(z.looseObject({ id: z.string() }));
const sessionSkills = z.looseObject({ skills: listedSkills });
const fakePTY = () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} });
const frontendIds = ['frontend-design-brief', 'frontend-interaction-states', 'frontend-responsive-layout'];
const addedSinceUntrackedCatalogs = ['bug-capture-diagnosis', ...frontendIds];
const previousReleaseIds = [
  'browser-behavior-testing', 'inspect-before-edit', 'design-implementation',
  'bug-capture-diagnosis', 'figma-reading',
];

test('service startup adds newly shipped seeds once without restoring or overwriting user choices', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-seed-upgrade-'));
  const path = join(storage, 'skills.yaml');
  const original = [skill('design-implementation', {name: 'My design rules', enabled: false}), skill('custom')];
  await writeFile(path, catalog(original));
  const startAndStop = async () => {
    const app = await createApp({storage});
    await app.close();
  };
  await startAndStop();
  const userSkills = new Skills(storage);
  assert.deepEqual((await userSkills.read()).skills.slice(0, 2), original);
  assert.deepEqual((await userSkills.read()).skills.map(s => s.id), [...original.map(s => s.id), ...addedSinceUntrackedCatalogs]);
  await userSkills.remove('bug-capture-diagnosis');
  const saved = await readFile(path, 'utf8');
  await startAndStop();
  assert.equal(await readFile(path, 'utf8'), saved);
});

test('a tracked upgrade keeps edits, disabled skills and deletions and installs each new default once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-frontend-upgrade-'));
  const path = join(directory, 'skills.yaml');
  const existing = [skill('design-implementation', { enabled: false }), skill('custom')];
  await writeFile(path, stringify({ version: 1, skills: existing, appliedSeedIds: previousReleaseIds }));
  const skills = new Skills(directory);
  await skills.syncSeeds();
  assert.deepEqual((await skills.read()).skills.slice(0, existing.length), existing);
  assert.deepEqual((await skills.list()).map(s => s.id), [...existing.map(s => s.id), ...frontendIds]);
  await skills.toggle(frontendIds[0], false);
  await skills.remove(frontendIds[1]);
  await skills.save(skill(frontendIds[2], { instructions: 'My layout rules' }));
  const customized = await readFile(path, 'utf8');
  await new Skills(directory).syncSeeds();
  assert.equal(await readFile(path, 'utf8'), customized);
});

test('fresh frontend defaults apply to standalone HTML and projects with arbitrary tooling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-frontend-projects-'));
  const skills = new Skills(directory);
  await skills.syncSeeds();
  const project = { path: directory };
  const expected = [...previousReleaseIds, ...frontendIds];
  assert.deepEqual((await skills.snapshot({ ...project, kind: 'html' })).map(s => s.id), expected);
  await writeFile(join(directory, 'package.json'), JSON.stringify({ devDependencies: { parcel: '2' } }));
  assert.deepEqual((await skills.snapshot(project)).map(s => s.id), expected);
});

test('a near-limit catalog can open and install deferred defaults after space is freed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-deferred-defaults-'));
  const custom = skill('custom', { instructions: 'a'.repeat(179600) });
  const original = stringify({ version: 1, skills: [custom], appliedSeedIds: previousReleaseIds });
  const path = join(directory, 'skills.yaml');
  await writeFile(path, original);
  const skills = new Skills(directory);
  await skills.syncSeeds();
  assert.equal(await readFile(path, 'utf8'), original);
  await skills.save(skill('custom'));
  await skills.syncSeeds();
  assert.deepEqual((await skills.list()).map(s => s.id), ['custom', ...frontendIds]);
});

test('seed deletion, edits and additions survive reopening the catalog', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-catalog-'));
  const skills = new Skills(directory);
  const [seed] = await skills.list();
  await skills.remove(seed.id);
  await skills.save(skill('my-skill'));
  await skills.save(skill('my-skill', {enabled:false, name:'Changed'}));
  const saved = await new Skills(directory).list();
  assert.equal(saved.some(item => item.id === seed.id), false);
  assert.equal(saved.find(item => item.id === 'my-skill')?.enabled, false);
  assert.equal(saved.find(item => item.id === 'my-skill')?.name, 'Changed');
});

test('only Piko catalog entries are listed, not native/project skill folders', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-skills-list-'));
  for (const folder of ['.claude', '.codex', '.agents']) {
    const path = join(directory, folder, 'skills', 'native-only');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'SKILL.md'), '# Never list or inject this native skill');
  }
  const skills = new Skills(directory),
    listed = await skills.list();
  assert.equal(listed.filter(s => s.id === 'bug-capture-diagnosis' && s.enabled).length, 1);
  assert.ok((await skills.snapshot({path: directory})).some(s => s.id === 'bug-capture-diagnosis'));
  assert.ok(listed.every((s) => s.scope === 'Piko' && s.path === join(directory, 'skills.yaml')));
  assert.ok(!JSON.stringify(listed).includes('native-only'));
  assert.ok(listed.some((s) => s.id === 'figma-reading'));
});

test('legacy Piko catalog is copied once, preserving custom skills, disabled choices and migration data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-skills-migrate-')),
    legacyPath = join(directory, 'legacy.yaml');
  const original = stringify({
    version: 1,
    nativeBrowserVerificationMigration: true,
    skills: [skill('custom', { enabled: false })],
  });
  await writeFile(legacyPath, original);
  const skills = new Skills(join(directory, 'new'), { legacyPath });
  assert.deepEqual(
    (await skills.list()).map((s) => [s.id, s.enabled]),
    [['custom', false]],
  );
  await skills.toggle('custom', true);
  assert.equal(await readFile(legacyPath, 'utf8'), original);
  await writeFile(legacyPath, catalog([skill('another')]));
  const saved = await skills.read();
  // Migration data is an extra key outside the catalog type; read it as untyped data.
  assert.equal(Reflect.get(saved, 'nativeBrowserVerificationMigration'), true);
  assert.deepEqual(
    saved.skills.map((s) => s.id),
    ['custom'],
  );
});

test('invalid user catalog is reported rather than replaced; concurrent toggles preserve both choices', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-skills-invalid-')),
    skills = new Skills(directory);
  const path = join(directory, 'skills.yaml');
  await writeFile(path, 'version: broken');
  await assert.rejects(() => skills.list(), /version/);
  assert.equal(await readFile(path, 'utf8'), 'version: broken');
  assert.throws(() => validateSkills(catalog([skill('duplicate'), skill('duplicate')])), /unique/);
  await writeFile(path, catalog([skill('one'), skill('two')]));
  await Promise.all([skills.toggle('one', false), skills.toggle('two', false)]);
  assert.ok((await skills.list()).every((s) => s.enabled === false));
  // A malformed toggle arrives as raw JSON, as it would from an unvalidated request body.
  const malformed = JSON.parse('{"id":"one","enabled":"true"}');
  await assert.rejects(() => skills.toggle(malformed.id, malformed.enabled), /boolean|invalid/);
});

test('skill snapshots filter disabled, project-specific and dependency-specific rules', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'piko-skills-scope-')),
    skills = new Skills(directory);
  const project = join(directory, 'sample-site');
  await mkdir(project);
  await writeFile(
    join(directory, 'skills.yaml'),
    catalog([
      skill('general'),
      skill('disabled', { enabled: false }),
      skill('sample', { projectFolder: 'sample-site' }),
      skill('other', { projectFolder: 'another' }),
      skill('design-system', { requiresDependency: '@example/ui' }),
    ]),
  );
  assert.deepEqual(
    (await skills.snapshot({ path: project })).map((s) => s.id),
    ['general', 'sample'],
  );
  assert.deepEqual(
    (await skills.snapshot({ path: project, kind: 'html' })).map((s) => s.id),
    ['general'],
  );
  await writeFile(
    join(project, 'package.json'),
    JSON.stringify({ devDependencies: { '@example/ui': '1' } }),
  );
  assert.deepEqual(
    (await skills.snapshot({ path: project })).map((s) => s.id),
    ['general', 'sample', 'design-system'],
  );
  await writeFile(join(project, 'package.json'), '{broken');
  await assert.rejects(() => skills.snapshot({ path: project }));
});

test('both providers have immutable session skills; toggle only affects future terminals and requires master token', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-skills-api-'));
  await writeFile(join(storage, 'skills.yaml'), catalog([skill('custom-marker')]));
  const launches: string[][] = [];
  const app = await createApp({
    storage,
    createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
    spawnImpl: (file, args) => {
      launches.push(args);
      return fakePTY();
    },
  });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  const sessions = await Promise.all(
    (['claude', 'codex'] as const).map((provider) =>
      app.sessions.create({ provider, projectId: project.id }),
    ),
  );
  const headers = { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' };
  const request = (path: string, value: unknown, auth: Record<string, string> = headers) =>
    fetch(app.origin + path, { method: 'POST', headers: auth, body: JSON.stringify(value) });
  assert.equal((await request('/api/skills', {}, {})).status, 403);
  const listed = listedSkills.parse(await (await request('/api/skills', {})).json());
  const enabledIds = ['custom-marker', ...addedSinceUntrackedCatalogs];
  assert.deepEqual(
    listed.map((s) => s.id),
    enabledIds,
  );
  const scoped = { ...headers, Authorization: 'Bearer ' + app.sessions.get(sessions[0].id).token };
  assert.equal(
    (await request('/api/skills/toggle', { id: 'custom-marker', enabled: false }, scoped)).status,
    403,
  );
  assert.equal(
    (await request('/api/skills/toggle', { id: 'custom-marker', enabled: false })).status,
    200,
  );
  for (const session of sessions) {
    const s = app.sessions.get(session.id);
    const response = await request(
      '/rpc',
      { session: session.id, method: 'skills' },
      { ...headers, Authorization: 'Bearer ' + s.token },
    );
    assert.deepEqual(
      sessionSkills.parse(await response.json()).skills.map((s) => s.id),
      enabledIds,
    );
    assert.deepEqual(session.pikoSkillIds, enabledIds);
    const next = await app.sessions.create({ provider: session.provider, projectId: project.id });
    assert.deepEqual(next.pikoSkillIds, addedSinceUntrackedCatalogs);
  }
  assert.ok(
    launches.some(
      (args) =>
        args.includes('--append-system-prompt') &&
        args.some((arg) => arg.includes('Instructions for custom-marker') &&
          frontendIds.every(id => arg.includes('[' + id + ']'))),
    ),
  );
  const codexArgs = launchArguments('codex', {
    id: 'test',
    projectPath: storage,
    mcpPath: '/safe/mcp.ts',
    instructions: 'Piko test',
  });
  assert.ok(
    !codexArgs.some(
      (arg) => arg.includes('developer_instructions') || arg.includes('skills.config'),
    ),
  );
  const persisted = await new Skills(storage).read();
  assert.deepEqual(persisted.skills.find(s => s.id === 'custom-marker'), skill('custom-marker', { enabled: false }));
  assert.ok(persisted.appliedSeedIds?.includes('bug-capture-diagnosis'));
});

test('capability contract scopes migrated skills to advertised tools without claiming fullscreen support', () => {
  const prompt = pikoInstructions([
    skill('legacy', { instructions: 'Old piko_browser set_test_view and capture:true prose.' }),
  ]);
  assert.match(prompt, /MCP server is piko_terminal/);
  assert.match(prompt, /not implemented here/);
  assert.match(prompt, /No implicit|no implicit/);
  assert.match(prompt, /Do not persist Piko configuration/);
  assert.match(prompt, /Old piko_browser/); // User prose remains intact; current contract follows it.
  assert.ok(
    prompt.indexOf('Current terminal capability contract') > prompt.indexOf('Old piko_browser'),
  );
});
