import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileWorkspaces } from '../server/file-workspaces.ts';
test('HTML folder uses an independent editable copy and authenticated preview', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'piko-terminal-html-')),
    source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'index.html'), '<h1>Original</h1>');
  await writeFile(join(source, 'app.js'), 'console.log("fixture")');
  const workspaces = new FileWorkspaces(join(root, 'data'));
  t.after(() => workspaces.close());
  const workspace = await workspaces.import('test-session', source);
  await writeFile(join(workspace.path, 'index.html'), '<h1>Edited copy</h1>');
  assert.equal(await readFile(join(source, 'index.html'), 'utf8'), '<h1>Original</h1>');
  assert.equal((await fetch(new URL('/', workspace.url))).status, 403);
  const first = await fetch(workspace.url, { redirect: 'manual' });
  assert.equal(first.status, 302);
  const cookieHeader = first.headers.get('set-cookie');
  const location = first.headers.get('location');
  if (!cookieHeader || !location) throw new Error('Preview redirect is missing its cookie or location.');
  const cookie = cookieHeader.split(';')[0];
  const response = await fetch(new URL(location, workspace.url), {
    headers: { cookie },
  });
  assert.match(await response.text(), /Edited copy/);
  await assert.rejects(
    () => workspaces.describe('other-session', workspace.id),
    /belongs to another/,
  );
});
test('HTML import refuses symbolic link escape', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'piko-terminal-link-')),
    source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'index.html'), '<h1>Fixture</h1>');
  await symlink('/etc', join(source, 'escape'));
  const workspaces = new FileWorkspaces(join(root, 'data'));
  t.after(() => workspaces.close());
  await assert.rejects(() => workspaces.import('test-session', source), /Symbolic links/);
});
