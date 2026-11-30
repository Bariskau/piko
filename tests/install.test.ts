import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readlink, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

test('release installer preserves previous installation on missing asset or checksum mismatch', {skip:process.platform==='win32'}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'piko-install-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const home = join(dir,'user with spaces'), bin = join(dir,'bin'), assets=join(dir,'assets');
  const payload=join(dir,'payload');
  for (const path of [home,bin,assets,join(payload,'build/extension')]) await mkdir(path,{recursive:true});
  await symlink(process.execPath,join(payload,'node'));
  for (const entry of ['native-host','piko']) await writeFile(join(payload,entry),'#!/bin/sh\necho "Service stopped. Run: piko"\n',{mode:0o755});
  await writeFile(join(payload,'package.json'),'{"version":"0.5.0"}');
  await writeFile(join(payload,'build/extension/manifest.json'),'{}');
  // Replace only the network transport, retaining the real installer and filesystem.
  await writeFile(join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = auth ]; then [ "$TEST_TRANSPORT" = gh ]; exit $?; fi',
    '[ "$1 $2 $3" = "release download v0.5.0" ] || exit 2',
    'for arg do dest="$arg"; done',
    'cp "$TEST_ASSETS"/* "$dest"',
  ].join('\n'), {mode: 0o755});
  await writeFile(join(bin, 'curl'), [
    '#!/bin/sh',
    '[ "$TEST_TRANSPORT" = curl ] || exit 2',
    'while [ "$1" != -o ]; do shift; done',
    'destination=$2; url=$3; file=$(basename "$destination")',
    '[ "$url" = "https://github.com/example/piko/releases/download/v0.5.0/$file" ] || exit 2',
    'cp "$TEST_ASSETS/$file" "$destination"',
  ].join('\n'), {mode: 0o755});
  const asset='piko-v0.5.0-'+process.platform+'-'+process.arch+'.tar.gz';
  execFileSync('/usr/bin/tar',['-czf',join(assets,asset),'-C',payload,'.']);
  const checksum=createHash('sha256').update(await readFile(join(assets,asset))).digest('hex');
  const sums=join(assets,asset+'.sha256');
  await writeFile(sums,checksum+'  '+asset+'\n');
  const script=join(dir,'install.sh');
  await writeFile(script,(await readFile(fileURLToPath(new URL('../install.sh',import.meta.url)),'utf8')).replace('@RELEASE_TAG@','v0.5.0'));
  const invoke=(transport = 'gh')=>execFileSync('/bin/sh',[script],{env:{...process.env,HOME:home,PATH:bin+':'+process.env.PATH,TEST_ASSETS:assets,TEST_TRANSPORT:transport,PIKO_RELEASE_REPOSITORY:'example/piko'},stdio:'pipe'}).toString();
  assert.match(invoke(),/Installed v0.5.0/);
  assert.match(invoke('curl'), /Installed v0.5.0/);
  const link=join(home,'.local/share/piko-cli/current');
  const original=await readlink(link);
  await writeFile(sums,'0'.repeat(64));
  assert.throws(invoke,/Checksum mismatch/);
  assert.throws(() => invoke('curl'), /Checksum mismatch/);
  assert.equal(await readlink(link),original);
  await rm(assets,{recursive:true});
  assert.throws(invoke,/Check gh auth status/);
  assert.throws(() => invoke('curl'), /Could not download/);
  assert.equal(await readlink(link),original);
});
