import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

export const windows = process.platform === 'win32';
export const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
export const windowsDirectory = process.env.SystemRoot || 'C:\\Windows';
export const windowsPowerShell = join(windowsDirectory, 'System32/WindowsPowerShell/v1.0/powershell.exe');
export const releaseBase = windows ? join(localAppData, 'PikoCLI') : join(homedir(), '.local/share/piko-cli');
export function searchPath(env: NodeJS.ProcessEnv) {
  return env.PATH ?? env.Path ?? (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] : '') ?? '';
}

async function executableFile(path: string) {
  try {
    await access(path, windows ? constants.F_OK : constants.X_OK);
    return (await stat(path)).isFile();
  } catch { return false; }
}

// Resolve npm/Corepack shims to their real program. Launch arguments always stay separate.
async function windowsProgram(path: string) {
  if (!path.toLowerCase().endsWith('.cmd')) return path;
  const text = await readFile(path, 'utf8');
  const refs = [...text.matchAll(/"%(?:dp0%|~dp0)[\\/]?([^"%\r\n]+?\.(?:[cm]?js|exe))"/gi)];
  for (const match of refs.reverse()) {
    const target = resolve(dirname(path), match[1]);
    if (/[/\\]node\.exe$/i.test(target)) continue;
    if (await executableFile(target)) return target;
  }
  // npm's own launcher computes its prefix before invoking this entry.
  const name = path.split(/[\\/]/).pop()?.toLowerCase();
  if (name === 'npm.cmd' || name === 'npx.cmd') {
    const target = join(dirname(path), 'node_modules/npm/bin', name.slice(0, -4) + '-cli.js');
    if (await executableFile(target)) return target;
  }
  return null;
}

export async function locateCommand(command: string, path: string, cwd = process.cwd()) {
  const direct = isAbsolute(command) || command.includes('/') || (windows && command.includes('\\'));
  const roots = direct ? [resolve(cwd, command)] : path.split(delimiter).filter(isAbsolute).map(dir => join(dir, command));
  for (const root of roots) {
    const candidates = windows && !extname(root) ? [root + '.exe', root + '.cmd', root + '.com'] : [root];
    for (const file of candidates) {
      if (!await executableFile(file)) continue;
      if (!windows) return file;
      const result = await windowsProgram(file);
      if (result && /\.(?:exe|com|[cm]?js)$/i.test(result)) return result;
    }
  }
  return null;
}

export function invocation(file: string, args: string[]) {
  return windows && /\.[cm]?js$/i.test(file)
    ? { file: process.execPath, args: [file, ...args] }
    : { file, args };
}
