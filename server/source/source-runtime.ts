import type { TemplateChildNode, ElementNode } from '@vue/compiler-dom';
import type { ParserPlugin } from '@babel/parser';
import type { Plugin } from 'vite';

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { relative, isAbsolute, resolve } from 'node:path';
import { parse } from '@vue/compiler-dom';
import { parse as parseJs } from '@babel/parser';
import { createRequire } from 'node:module';
import MagicString from 'magic-string';
import { isRecord } from '../../shared/value.ts';
type AdapterOptions = { root: string; projectId?: string; kind: 'vite' | 'webpack' | 'vue-cli' };
type WebpackCompiler = { options: { mode?: string; module?: { rules?: unknown[] } } };

function isPromise(value: unknown): value is PromiseLike<unknown> {
  return (
    (isRecord(value) || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function pluginsOf(config: Record<string, unknown>) {
  return Array.isArray(config.plugins) ? (config.plugins as unknown[]) : [];
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 20);
const skipped = new Set([
  'template',
  'slot',
  'script',
  'style',
  'transition',
  'transition-group',
  'Transition',
  'TransitionGroup',
  'Teleport',
  'teleport',
  'KeepAlive',
  'keep-alive',
  'Suspense',
  'suspense',
]);

// Custom compilers can attach this value to the generated element at an authored
// location. The service verifies project identity, content hash and coordinates.
function createSourceMarker(root: string, filename: string, source: string, projectId?: string) {
  if (process.env.NODE_ENV === 'production' || !isAbsolute(filename) || !existsSync(filename))
    return null;
  const project = realpathSync(root);
  const file = relative(project, realpathSync(filename)).replaceAll('\\', '/');
  if (
    !file ||
    file === '..' ||
    file.startsWith('../') ||
    isAbsolute(file) ||
    file.split('/').includes('node_modules')
  )
    return null;
  const identity = projectId || hash(project),
    contentHash = hash(source);
  return (line: number, column: number, tag: string) =>
    encodeURIComponent(
      JSON.stringify({
        v: 1,
        project: identity,
        file,
        line,
        column,
        tag,
        hash: contentHash,
      }),
    );
}

function transformTemplate(source: string, filename: string, root: string, projectId?: string) {
  const markerAt = createSourceMarker(root, filename, source, projectId);
  if (!markerAt) return null;
  const vue = filename.endsWith('.vue');
  const ast = parse(source, { parseMode: vue ? 'sfc' : 'html' });
  const template = ast.children.find(
    (node): node is ElementNode => node.type === 1 && node.tag === 'template',
  );
  const langAttr = template?.props.find((prop) => prop.type === 6 && prop.name === 'lang');
  const lang = langAttr?.type === 6 ? langAttr.value?.content : undefined;
  if (
    vue &&
    (!template || template.props?.some((p) => p.name === 'src') || (lang && lang !== 'html'))
  )
    return null;
  const output = new MagicString(source);
  let count = 0;
  const visit = (node: TemplateChildNode) => {
    if (
      node.type === 1 &&
      !skipped.has(node.tag) &&
      !node.props?.some((p) => p.name === 'v-pre' || (p.type === 7 && p.name === 'pre'))
    ) {
      if (!node.props?.some((p) => p.name === 'data-piko-source')) {
        const { line, column, offset } = node.loc.start;
        const marker = markerAt(line, column, node.tag);
        // Insert after the tag name, without touching existing directive values.
        output.appendLeft(offset + 1 + node.tag.length, ` data-piko-source="${marker}"`);
        count++;
      }
    }
    if (
      node.type === 1 &&
      node.props?.some((p) => p.name === 'v-pre' || (p.type === 7 && p.name === 'pre'))
    )
      return;
    if (node.type === 1) for (const child of node.children) visit(child);
  };
  for (const node of vue ? template?.children || [] : ast.children) visit(node);
  return count
    ? {
        code: output.toString(),
        map: output.generateMap({ source: filename, includeContent: true, hires: true }),
      }
    : null;
}

function transformVue(source: string, filename: string, root: string, projectId?: string) {
  return filename.endsWith('.vue') ? transformTemplate(source, filename, root, projectId) : null;
}

function vitePlugin(root: string, projectId?: string): Plugin {
  let enabled = false;
  return {
    name: 'piko:source-link',
    enforce: 'pre',
    apply: 'serve',
    configResolved(config) {
      enabled = config.command === 'serve' && !config.isProduction;
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        if (enabled) return transformSource(html, context.filename, root, projectId)?.code;
      },
    },
    transform(source, id) {
      if (!enabled || id.includes('?')) return null;
      return transformSource(source, id, root, projectId);
    },
  };
}
function webpackConfig(config: unknown, options: AdapterOptions): unknown {
  if (Array.isArray(config)) return config.map((c) => webpackConfig(c, options));
  if (!isRecord(config)) throw new Error('Piko expects a Webpack configuration object.');
  // Webpack CLI applies --mode after loading config. Check the resolved mode
  // in apply(), not process.env while the config file is being evaluated.
  const plugin = {
    apply(compiler: WebpackCompiler) {
      if (compiler.options.mode !== 'development' || process.env.NODE_ENV === 'production') return;
      const rule = {
        test: /\.(html?|vue|svelte|[cm]?[jt]sx?)$/,
        enforce: 'pre',
        include: options.root,
        exclude: /node_modules/,
        use: [
          {
            loader: resolve(__dirname, 'source-loader.cjs'),
            options: { root: options.root, projectId: options.projectId },
          },
        ],
      };
      compiler.options.module ||= {};
      compiler.options.module.rules ||= [];
      compiler.options.module.rules.unshift(rule);
    },
  };
  return { ...config, plugins: [...pluginsOf(config), plugin] };
}
function wrapConfig(config: unknown, options: AdapterOptions): unknown {
  if (isPromise(config)) return config.then((c) => wrapConfig(c, options));
  if (typeof config === 'function')
    return function (this: unknown, ...args: unknown[]) {
      const result: unknown = Reflect.apply(config, this, args);
      const apply = (c: unknown): unknown =>
        options.kind === 'vite'
          ? addVite(c, options)
          : options.kind === 'vue-cli'
            ? wrapConfig(c, options)
            : webpackConfig(c, options);
      return isPromise(result) ? result.then(apply) : apply(result);
    };
  if (options.kind === 'vite') return addVite(config, options);
  if (options.kind === 'vue-cli') {
    if (process.env.NODE_ENV !== 'development') return config;
    if (!isRecord(config)) throw new Error('Piko expects a Vue CLI configuration object.');
    const original = config.configureWebpack;
    return {
      ...config,
      configureWebpack(current: Record<string, unknown>) {
        const result: unknown =
          typeof original === 'function' ? Reflect.apply(original, this, [current]) : original;
        if (isPromise(result))
          throw new Error('Piko does not support async Vue CLI configureWebpack.');
        if (result) return webpackConfig(result, options);
        Object.assign(current, webpackConfig(current, options));
      },
    };
  }
  return webpackConfig(config, options);
}
function addVite(config: unknown, options: AdapterOptions) {
  if (!isRecord(config)) throw new Error('Piko expects a Vite configuration object.');
  return {
    ...config,
    plugins: [vitePlugin(options.root, options.projectId), ...pluginsOf(config)],
  };
}
function transformSource(source: string, filename: string, root: string, projectId?: string) {
  // A framework plugin may own virtual modules, a custom grammar, or generated templates.
  // Instrumentation is optional. Leave those inputs to the project's compiler.
  if (!isAbsolute(filename) || filename.includes('\0') || !existsSync(filename)) return null;
  try {
    return transformFile(source, filename, root, projectId);
  } catch {
    return null;
  }
}
function transformFile(source: string, filename: string, root: string, projectId?: string) {
  if (/\.(vue|html?)$/.test(filename)) return transformTemplate(source, filename, root, projectId);
  if (
    !/\.(svelte|[cm]?[jt]sx?)$/.test(filename) ||
    /\.[cm]?ts$/.test(filename) ||
    !source.includes('<')
  )
    return null;
  const file = filename;
  const markerAt = createSourceMarker(root, filename, source, projectId);
  if (!markerAt) return null;
  const output = new MagicString(source);
  let count = 0;
  const mark = (offset: number, tag: string) => {
    const prefix = source.slice(0, offset),
      lines = prefix.split('\n');
    const marker = markerAt(lines.length, lines[lines.length - 1].length + 1, tag);
    output.appendLeft(offset + 1 + tag.length, ` data-piko-source="${marker}"`);
    count++;
  };
  if (file.endsWith('.svelte')) {
    // Use the project's own compiler so its template grammar stays version-correct.
    const compiler: unknown = createRequire(resolve(root, 'package.json'))('svelte/compiler');
    if (!isRecord(compiler) || typeof compiler.parse !== 'function')
      throw new Error('Unable to load the project’s Svelte compiler.');
    const parseSvelte = compiler.parse as (
      source: string,
      options: { filename: string; modern: boolean },
    ) => unknown;
    const ast = parseSvelte(source, { filename, modern: true });
    const walk = (node: unknown) => {
      if (!isRecord(node)) return;
      if (
        (node.type === 'RegularElement' || node.type === 'Element') &&
        typeof node.start === 'number' &&
        typeof node.name === 'string' &&
        /^[a-z]/.test(node.name) &&
        !(
          Array.isArray(node.attributes) &&
          node.attributes.some(
            (attribute: unknown) => isRecord(attribute) && attribute.name === 'data-piko-source',
          )
        )
      )
        mark(node.start, node.name);
      for (const [key, value] of Object.entries(node)) {
        if (['attributes', 'instance', 'module', 'css', 'metadata', 'loc'].includes(key)) continue;
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') walk(value);
      }
    };
    if (isRecord(ast)) walk(ast.fragment || ast.html);
  } else {
    const plugins: ParserPlugin[] = [];
    if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript');
    if (!/\.[cm]?ts$/.test(file)) plugins.push('jsx');
    const ast = parseJs(source, { sourceType: 'unambiguous', plugins });
    const walk = (node: unknown) => {
      if (!isRecord(node)) return;
      if (
        node.type === 'JSXOpeningElement' &&
        typeof node.start === 'number' &&
        isRecord(node.name) &&
        node.name.type === 'JSXIdentifier' &&
        typeof node.name.name === 'string' &&
        /^[a-z]/.test(node.name.name) &&
        Array.isArray(node.attributes) &&
        !node.attributes.some(
          (attribute: unknown) =>
            isRecord(attribute) &&
            attribute.type === 'JSXAttribute' &&
            isRecord(attribute.name) &&
            attribute.name.name === 'data-piko-source',
        )
      )
        mark(node.start, node.name.name);
      for (const [key, value] of Object.entries(node)) {
        if (['loc', 'comments', 'tokens'].includes(key)) continue;
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') walk(value);
      }
    };
    walk(ast);
  }
  return count
    ? {
        code: output.toString(),
        map: output.generateMap({ source: filename, includeContent: true, hires: true }),
      }
    : null;
}
export { createSourceMarker, transformVue, transformSource, vitePlugin, wrapConfig, hash };
