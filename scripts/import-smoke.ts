// Reads the supplied archive, edits only a temporary imported copy, exports it.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { FileWorkspaces } from '../server/file-workspaces.ts';
const path = process.argv[2];
if (!path) throw new Error('Pass an HTML file, folder or ZIP path.');
const root = await mkdtemp(join(tmpdir(), 'piko-next-import-')),
  workspaces = new FileWorkspaces(root);
const digest = async () =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
const before = await digest();
try {
  const workspace = await workspaces.import('fixture', path);
  const first = await fetch(workspace.url, { redirect: 'manual' });
  if (first.status !== 302) throw new Error('Preview auth bootstrap failed');
  const cookieHeader = first.headers.get('set-cookie');
  const location = first.headers.get('location');
  if (!cookieHeader || !location) throw new Error('Preview redirect is missing its cookie or location.');
  const cookie = cookieHeader.split(';')[0];
  const page = await fetch(new URL(location, workspace.url), {
    headers: { cookie },
  });
  if (page.status !== 200) throw new Error('Preview failed');
  await writeFile(
    join(workspace.path, 'piko-smoke.txt'),
    'Synthetic export fixture; original archive unchanged.',
  );
  const exported = await workspaces.export('fixture', workspace.id),
    download = await fetch(exported);
  const bytes = Buffer.from(await download.arrayBuffer());
  if (download.status !== 200 || bytes.subarray(0, 2).toString() !== 'PK')
    throw new Error('Export is not a ZIP');
  if ((await digest()) !== before) throw new Error('Original archive changed');
  console.log(
    JSON.stringify({
      imported: true,
      preview: true,
      exported: true,
      exportBytes: bytes.length,
      originalUnchanged: true,
      artifacts: root,
    }),
  );
} finally {
  await workspaces.close();
}
