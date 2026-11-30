import { build } from 'vite';
import { build as bundle } from 'esbuild';
import vue from '@vitejs/plugin-vue';
import { cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root=fileURLToPath(new URL('..',import.meta.url)), extension=join(root,'extension');
export const EXTENSION_OUT=join(root,'build/extension');
export async function buildExtension({outDir=EXTENSION_OUT}={}) {
  const define={__PIKO_DEV__:JSON.stringify(process.env.PIKO_DEV==='1')};
  await build({
    root:extension,define,configFile:false,base:'./',plugins:[vue()],logLevel:'warn',
    build: {
      target: 'chrome116',
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        input: join(extension, 'panel.html'),
        output: {
          codeSplitting: {
            groups: [
              { name: 'terminal', test: /node_modules[\\/]@xterm[\\/]/ },
              { name: 'editor', test: /node_modules[\\/](@codemirror|@lezer)[\\/]/ },
            ],
          },
        },
      },
    },
  });
  for(const entry of ['background','content']){
    await bundle({entryPoints:[join(extension,entry+'.ts')],outfile:join(outDir,entry+'.js'),
      bundle:true,define,format:entry==='content'?'iife':'esm',target:'chrome116',platform:'browser'});
  }
  await cp(join(extension,'manifest.json'),join(outDir,'manifest.json'));
  await cp(join(root,'THIRD-PARTY-NOTICES.txt'),join(outDir,'THIRD-PARTY-NOTICES.txt'));
  return outDir;
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await buildExtension();
