// Test-only: lets node:test import .vue files by compiling them with @vue/compiler-sfc
// (script setup + inlined template, the same compiler the Vite build uses). Styles are ignored.
import { registerHooks } from 'node:module';
import { transformSync } from 'esbuild';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { compileScript, parse } from '@vue/compiler-sfc';

registerHooks({
  // Bundled pixel icons: `pkg/svg/name.svg?inline` becomes a data URL, as Vite builds it.
  resolve(specifier, context, nextResolve) {
    if(context.parentURL?.startsWith(new URL('../../extension/',import.meta.url).href)
      && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const sibling=new URL(specifier.slice(0,-3)+'.ts',context.parentURL);
      if(existsSync(sibling)) return nextResolve(sibling.href,context);
    }
    if (!specifier.endsWith('.svg?inline')) return nextResolve(specifier, context);
    const resolved = nextResolve(specifier.slice(0, -'?inline'.length), context);
    return { ...resolved, url: resolved.url + '?inline', shortCircuit: true };
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.svg?inline')) {
      const svg = readFileSync(fileURLToPath(url.slice(0, -'?inline'.length)), 'utf8');
      const data = 'data:image/svg+xml,' + encodeURIComponent(svg.trim());
      return {
        format: 'module',
        source: `export default ${JSON.stringify(data)};`,
        shortCircuit: true,
      };
    }
    if (!url.startsWith('file:') || !url.endsWith('.vue')) return nextLoad(url, context);
    const filename = fileURLToPath(url);
    const { descriptor, errors } = parse(readFileSync(filename, 'utf8'), { filename });
    if (errors.length) throw errors[0];
    const id = createHash('sha256').update(filename).digest('hex').slice(0, 8);
    const { content } = compileScript(descriptor, { id, inlineTemplate: true });
    const source = descriptor.scriptSetup?.lang === 'ts'
      ? transformSync(content, { loader: 'ts', sourcefile: filename, target: 'esnext' }).code
      : content;
    return { format: 'module', source, shortCircuit: true };
  },
});
