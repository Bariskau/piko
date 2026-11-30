import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildSourceAdapter } from './build-source.ts';
import { buildExtension } from './build-frontend.ts';
import { build as bundle } from 'esbuild';
const root = fileURLToPath(new URL('..', import.meta.url));
if (process.argv.includes('--dev')) process.env.PIKO_DEV = '1';
await mkdir(join(root, 'build'), { recursive: true });
await buildSourceAdapter();
// node-pty's npm macOS prebuild can arrive without its helper executable bit.
if (process.platform === 'darwin')
  await chmod(
    join(root, 'node_modules/node-pty/prebuilds', `darwin-${process.arch}`, 'spawn-helper'),
    0o755,
  );
// Recreates only build/extension so removed source assets cannot leak into later bundles
// (for example obsolete icon files); the side panel shell is compiled into it.
await buildExtension();
if (process.env.PIKO_DEV === '1') {
  // Inline dependencies and version metadata. Retain checkout identity for the
  // service compatibility check, without reading any files under Documents.
  const entry = new URL('../server/native-host.ts', import.meta.url);
  await bundle({
    entryPoints: [fileURLToPath(entry)],
    outfile: join(root, 'build/native-host-dev.mjs'),
    platform: 'node',
    format: 'esm',
    target: 'node25',
    bundle: true,
    banner: { js: "const pikoDevEntry = process.env.PIKO_DEV_ENTRY_URL || new URL('../server/native-host.ts', import.meta.url).href;" },
    define: { 'import.meta.url': 'pikoDevEntry' },
  });
}
const windows = process.platform === 'win32';
const launcher = join(root, 'build', windows ? 'native-host.cmd' : 'native-host');
// This checkout-local helper is also portable when the project moves.
const script = windows
  ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "%~dp0..\\server\\native-host.ts"\r\n'
  : '#!/bin/sh\nexec node "$(dirname "$0")/../server/native-host.ts"\n';
await writeFile(launcher, script, { mode: 0o700 });
console.log('Built Chrome extension at ' + join(root, 'build/extension'));
