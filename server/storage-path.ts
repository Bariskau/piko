import { homedir } from 'node:os';
import { join } from 'node:path';
export function appData(name: string) {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), name);
  if (process.platform === 'linux') return join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), name);
  return join(homedir(), 'Library/Application Support', name);
}
export const defaultStorage = appData('Piko Terminal Next');
