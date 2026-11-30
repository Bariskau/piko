import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (process.platform !== 'darwin' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a macOS release build.');
const out = join(root, 'dist', 'v' + version, 'darwin-' + process.arch);
const archive = `piko-v${version}-darwin-${process.arch}.tar.gz`;
const media = await mkdtemp(join(tmpdir(), 'piko-media-'));
try {
  const payload = join(media, '.payload');
  await mkdir(payload);
  for (const file of ['install.sh', archive, archive + '.sha256']) {
    await copyFile(join(out, file), join(payload, file));
  }
  const entry = 'Install Piko.command';
  await copyFile(join(root, 'scripts', entry), join(media, entry));
  await chmod(join(media, entry), 0o755);
  const image = join(out, `Piko-${version}-${process.arch}.dmg`);
  execFileSync('hdiutil', ['create', '-ov', '-srcfolder', media, '-volname', 'Install Piko', '-format', 'UDZO', image], {stdio:'inherit'});
} finally {
  await rm(media, {recursive:true, force:true});
}
