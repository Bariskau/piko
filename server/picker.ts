import { execFile } from 'node:child_process';
import { windowsPowerShell } from './platform.ts';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const execute = promisify(execFile);
let picking = false;
export async function pick(mode: 'project' | 'files' | 'html'): Promise<string[]> {
  if (picking) throw new Error('A file picker is already open. Choose or cancel first.');
  picking = true;
  try {
    const override = process.env.PIKO_PROJECT_PICKER;
    const native = (file: string) => fileURLToPath(new URL('../native/' + file, import.meta.url));
    let program = override || '/usr/bin/osascript';
    let args: string[] = [mode];
    if (!override) {
      if (process.platform === 'win32') {
        program = windowsPowerShell;
        args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-STA', '-File', native('windows-files.ps1'), mode];
      } else if (process.platform === 'linux') {
        program = 'python3';
        args = [native('linux-files.py'), mode];
      } else {
        args = ['-l', 'JavaScript', native('macos-files.js'), mode];
      }
    }
    const { stdout } = await execute(program, args, { timeout: 180000, maxBuffer: 100000, windowsHide: true })
      .catch((error: Error) => {
        if (!override && process.platform === 'linux')
          throw Error('Could not open the Linux file chooser. Use a desktop session with Python 3 and Tk, or add a project with piko .');
        throw error;
      });
    const paths = JSON.parse(stdout);
    if (
      !Array.isArray(paths) ||
      paths.some((p) => typeof p !== 'string' || !isAbsolute(p) || /[\x00-\x1f]/.test(p))
    )
      throw new Error('Invalid file selection.');
    return paths;
  } finally {
    picking = false;
  }
}
