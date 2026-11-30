import type { Sessions } from '../server/sessions.ts';

export type SmokeSession = ReturnType<Sessions['get']>;

export function smokeProviders(args = process.argv.slice(2)): ('claude' | 'codex')[] {
  if (!args.length) return ['claude', 'codex'];
  return args.map((arg) => {
    if (arg === 'claude' || arg === 'codex') return arg;
    throw new Error('Unknown provider: ' + arg);
  });
}
