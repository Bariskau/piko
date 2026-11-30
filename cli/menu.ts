import { emitKeypressEvents, type Key } from 'node:readline';
import { stdin, stdout } from 'node:process';

export type Action = 'update' | 'extension' | 'refresh' | 'leave' | 'stop';
export interface MenuItem {
  action: Action;
  label: string;
}
export function renderMenu(
  title: string,
  details: string[],
  items: MenuItem[],
  selected: number,
  width: number,
) {
  const cols = Math.max(1, width - 1);
  const line = '═'.repeat(Math.min(56, cols));
  const orange = '\x1b[38;5;209m',
    reset = '\x1b[0m';
  // Do not let paths or remote error strings emit control sequences or wrap the menu.
  const fit = (s: string) =>
    Array.from(s.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
      .slice(0, cols)
      .join('');
  return [
    orange + line + reset,
    orange + '\x1b[1m' + fit(title) + reset,
    ...details.map((d) => fit('  ' + d)),
    orange + line + reset,
    '',
    ...items.map((item, i) =>
      i === selected
        ? '\x1b[7;1m' + fit(' ★ ' + item.label + ' ') + reset
        : fit('   ☆ ' + item.label),
    ),
    '',
    '\x1b[2m' + fit(' ↑ / ↓  Navigate   Enter  Select   q  Leave running') + reset,
  ].join('\n');
}
export async function choose(
  title: string,
  details: string[],
  items: MenuItem[],
  initial: Action,
): Promise<Action> {
  let selected = Math.max(
    0,
    items.findIndex((i) => i.action === initial),
  );
  const draw = () =>
    stdout.write(
      '\x1b[H\x1b[2J' + renderMenu(title, details, items, selected, stdout.columns || 80),
    );
  emitKeypressEvents(stdin);
  const raw = stdin.isRaw;
  return new Promise((resolve) => {
    const finish = (action: Action) => {
      stdin.off('keypress', key);
      stdout.off('resize', draw);
      stdin.setRawMode(raw);
      stdin.pause();
      stdout.write('\x1b[?25h\x1b[?1049l');
      resolve(action);
    };
    const key = (_text: string, k: Key) => {
      if (k.name === 'q' || k.name === 'escape' || (k.ctrl && k.name === 'c'))
        return finish('leave');
      if (k.name === 'return' || k.name === 'enter') return finish(items[selected].action);
      if (k.name === 'up' || k.name === 'down') {
        selected = (selected + (k.name === 'up' ? -1 : 1) + items.length) % items.length;
        draw();
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('keypress', key);
    stdout.on('resize', draw);
    stdout.write('\x1b[?1049h\x1b[?25l');
    draw();
  });
}
