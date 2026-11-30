import { isErrno, isRecord } from '../../shared/value.ts';

export async function readProjectPackage(
  root: string,
  optional = false,
): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (!isRecord(value)) throw new Error('Invalid project package.json.');
    return value;
  } catch (error) {
    if (optional && isErrno(error, 'ENOENT')) return {};
    throw error;
  }
}

export function projectScripts(pkg: Record<string, unknown>): [string, string][] {
  return isRecord(pkg.scripts)
    ? Object.entries(pkg.scripts).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      )
    : [];
}

export function developmentScripts(pkg: Record<string, unknown>): [string, string][] {
  return projectScripts(pkg).filter(
    ([name, command]) =>
      /^(dev|serve|start)(:|$)/.test(name) &&
      !/\b(build|preview|production|deploy)\b/.test(command),
  );
}
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
export function projectDependencies(pkg: Record<string, unknown>) {
  return {
    ...(isRecord(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}),
  };
}

export async function detectProject(root: string) {
  const pkg = await readProjectPackage(root, true);
  const dependencies = projectDependencies(pkg);
  const scripts = projectScripts(pkg)
    .map(([, script]) => script)
    .join(' ');
  const files = await readdir(root);
  const vite =
    !!dependencies.vite || /\bvite\b/.test(scripts) || files.some((f) => /^vite\.config\./.test(f));
  const webpack =
    !!dependencies.webpack ||
    /\bwebpack\b|vue-cli-service/.test(scripts) ||
    !!dependencies['@vue/cli-service'] ||
    files.some((f) => /^webpack[.\-].*\.(js|cjs|mjs|ts)$/.test(f));
  return {
    name: typeof pkg.name === 'string' ? pkg.name || null : null,
    bundler:
      vite && webpack
        ? 'ambiguous (vite + webpack)'
        : vite
          ? 'vite'
          : webpack
            ? 'webpack'
            : 'unknown',
    framework: dependencies.vue
      ? 'vue'
      : dependencies.react
        ? 'react'
        : dependencies.svelte
          ? 'svelte'
          : 'unknown',
  };
}
