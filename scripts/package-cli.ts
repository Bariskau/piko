import { releaseRepository } from '../cli/updates.ts';
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, readdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createWriteStream, createReadStream } from 'node:fs';

import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';

const platform = process.env.PIKO_TARGET_PLATFORM || process.platform;
const arch = process.env.PIKO_TARGET_ARCH || process.arch;
if (!['darwin','linux','win32'].includes(platform) || !['arm64','x64'].includes(arch))
  throw Error('Unsupported release target.');
const cross = platform !== process.platform || arch !== process.arch;
if (cross && (platform === 'linux' || !process.env.PIKO_TARGET_NODE || !process.env.PIKO_TARGET_LICENSE))
  throw Error('Build Linux natively. For cross-packaging Windows or macOS, provide a verified matching Node runtime and license.');
const isWindows = platform === 'win32';
const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a numeric release version.');
const requestedRepository = process.env.PIKO_RELEASE_REPOSITORY || process.env.GITHUB_REPOSITORY;
const repository = releaseRepository(requestedRepository);
if (requestedRepository && !repository) throw Error('Expected a GitHub owner/repository for releases.');
const tag = 'v' + version;
const stage = await mkdtemp(join(tmpdir(), 'piko-release-'));
const out = join(root, 'dist', tag, platform + '-' + arch);
await mkdir(out, { recursive: true });
try {
  for (const path of ['package.json', 'package-lock.json', 'server', 'cli', 'shared', 'seeds', 'native', 'build/extension', 'build/source-adapter', 'THIRD-PARTY-NOTICES.txt']) {
    await cp(join(root, path), join(stage, path), { recursive: true,
      // Compatibility files for already-running pre-migration dev services aren't release assets.
      filter: source => !['source-runtime.bundle.cjs', 'source-preload.cjs', 'source-loader.cjs']
        .some(name => source === join(root, 'server/source', name)),
    });
  }
  if (repository) {
    const path = join(stage, 'package.json');
    const metadata = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({...metadata, pikoReleaseRepository: repository}, null, 2) + '\n');
  }
  const runtime = process.env.PIKO_TARGET_NODE || process.execPath;
  const license = process.env.PIKO_TARGET_LICENSE || join(isWindows ? dirname(runtime) : dirname(dirname(runtime)), 'LICENSE');
  await cp(runtime, join(stage, isWindows ? 'node.exe' : 'node'));
  await cp(license, join(stage, 'Node-LICENSE'));
  const npmArgs = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-bin-links'];
  const npm = (args: string[]) => {
    const entry = process.env.npm_execpath || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : '');
    execFileSync(entry ? process.execPath : 'npm', entry ? [entry, ...args] : args, {
      cwd: stage, stdio: 'inherit', env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '1' },
    });
  };
  npm(npmArgs);
  if (platform === 'linux') npm(['rebuild', 'node-pty', '--no-bin-links']);
  const pty = join(stage, 'node_modules/node-pty');
  const prebuilds = join(pty, 'prebuilds');
  for (const target of await readdir(prebuilds))
    if (target !== platform + '-' + arch) await rm(join(prebuilds, target), { recursive: true });
  if (platform === 'darwin') await chmod(join(prebuilds, 'darwin-' + arch, 'spawn-helper'), 0o755);
  if (isWindows) {
    for (const [name, entry] of [['piko','cli\\piko.ts'], ['native-host','server\\native-host.ts']]) {
      const command = '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0node.exe" "%~dp0' + entry + '"' + (name === 'piko' ? ' %*' : '') + '\r\n';
      await writeFile(join(stage, name + '.cmd'), command);
    }
  } else {
    const launcher = '#!/bin/sh\nroot="$HOME/.local/share/piko-cli/current"\nexport PIKO_EXTENSION_FOLDER="$root/build/extension"\n';
    for (const [name, entry] of [['piko','cli/piko.ts'], ['native-host','server/native-host.ts']]) {
      await writeFile(join(stage, name), launcher + 'exec "$root/node" "$root/' + entry + '" "$@"\n', { mode: 0o755 });
    }
  }
  const asset = 'piko-' + tag + '-' + platform + '-' + arch + '.tar.gz';
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const bsdTar = /bsdtar|libarchive/i.test(execFileSync(tar, ['--version'], {encoding: 'utf8'}));
  const metadata = bsdTar
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-acls', '--no-xattrs', '--no-fflags',
       ...(process.platform === 'darwin' ? ['--no-mac-metadata'] : [])]
    : ['--owner=0', '--group=0', '--numeric-owner'];
  execFileSync(tar, [...metadata, '-czf', join(out, asset), '-C', stage, '.']);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(out, asset))) hash.update(chunk);
  await writeFile(join(out, asset + '.sha256'), hash.digest('hex') + '  ' + asset + '\n');
  const installer = isWindows ? 'install.ps1' : 'install.sh';
  const script = (await readFile(join(root, installer), 'utf8')).replace('@RELEASE_TAG@', tag).replace('@RELEASE_REPOSITORY@', repository || '');
  await writeFile(join(out, installer), script);
  const zip = new yazl.ZipFile();
  for (const file of [installer, asset, asset + '.sha256']) zip.addFile(join(out, file), file, {compress: false});
  const writing = pipeline(zip.outputStream, createWriteStream(join(out, asset.replace('.tar.gz', '-offline.zip'))));
  zip.end();
  await writing;
  console.log(out);
} finally { await rm(stage, { recursive: true, force: true }); }
