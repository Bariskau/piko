// Real CLI / PTY smoke. Runs only synthetic prompts in a new scratch directory.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';
const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-live-'));
const fixture = join(storage, 'fixture');
await mkdir(fixture);
await writeFile(
  join(fixture, 'README.md'),
  'Synthetic Piko Terminal smoke fixture. Do not change files.\n',
);
const app = await createApp({ storage });
const project = await app.store.addProject(fixture);
const selected = smokeProviders();
const result = [];
function screen(s: SmokeSession) {
  return Array.from(
    { length: s.screen.buffer.active.length },
    (_, i) => s.screen.buffer.active.getLine(i)?.translateToString(true) || '',
  ).join('\n');
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
try {
  for (const provider of selected) {
    const info = await app.sessions.create({
      provider,
      projectId: project.id,
      cols: 100,
      rows: 36,
    });
    const s = app.sessions.get(info.id);
    let submitted = false,
      done = false,
      handled = new Set();
    // Headless terminal handles native capability queries without a connected UI.
    s.screen.onData((data) => s.term.write(data));
    for (let n = 0; n < 120; n++) {
      await wait(1000);
      const text = screen(s);
      if (n % 15 === 0)
        console.log(
          provider +
            ': ' +
            (submitted ? 'waiting for synthetic reply' : 'waiting for native prompt'),
        );
      if (!submitted) {
        if (
          /choose the text style|choose.*theme|Let’s get started|Let's get started/i.test(text) &&
          !handled.has('theme')
        ) {
          handled.add('theme');
          s.term.write('\r');
          continue;
        }
        if (
          /trust this folder|trust the files in this folder|Do you trust the contents|Yes, I trust this folder/i.test(
            text,
          ) &&
          !handled.has('trust')
        ) {
          handled.add('trust');
          if (/❯ No, exit/.test(text)) s.term.write('\x1b[B');
          await wait(150);
          s.term.write('\r');
          continue;
        }
        if (/Enter to confirm|Press Enter to continue/.test(text) && !handled.has('continue')) {
          handled.add('continue');
          s.term.write('\r');
          continue;
        }
        if (/❯|›|Ask Codex|How can I help|for shortcuts/.test(text)) {
          await wait(1500);
          s.term.write(
            paste(
              'This is a terminal rendering smoke test. Do not use tools or read or change files. Reply with exactly PIKO_NATIVE_OK on its own line.',
            ),
          );
          await wait(150);
          s.term.write('\r');
          submitted = true;
        }
      } else if ((text.match(/PIKO_NATIVE_OK/g) || []).length >= 2) {
        done = true;
        break;
      }
      if (s.status === 'exited') break;
    }
    await writeFile(join(storage, provider + '-screen.txt'), screen(s), { mode: 0o600 });
    result.push({ provider, submitted, reply: done, status: s.status });
    app.sessions.close(info.id);
  }
  console.log(JSON.stringify({ result, artifacts: storage }));
} finally {
  await app.close();
}
if (result.some((r) => !r.reply)) process.exitCode = 1;
