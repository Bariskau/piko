import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// This adapter runs inside the user's dev server, without depending on Piko's node_modules.
export async function buildSourceAdapter() {
  await build({
    entryPoints: Object.fromEntries(
      ['source-runtime', 'source-loader', 'source-preload'].map((name) => [
        name,
        fileURLToPath(
          new URL(
            '../server/source/' + name + (name === 'source-loader' ? '.cts' : '.ts'),
            import.meta.url,
          ),
        ),
      ]),
    ),
    outdir: fileURLToPath(new URL('../build/source-adapter/', import.meta.url)),
    outExtension: { '.js': '.cjs' },
    external: ['./source-runtime.cjs', './launch.json'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    legalComments: 'eof',
    minify: true,
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildSourceAdapter();
