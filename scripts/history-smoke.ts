// Real native terminals, synthetic user messages only; never a user's open chat.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';
const root = await mkdtemp(join(tmpdir(), 'piko-history-smoke-')),
  fixture = join(root, 'fixture'),
  storage = join(root, 'state');
await mkdir(fixture);
let app = await createApp({ storage });
const project = await app.store.addProject(fixture),
  results = [];
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const screen = (s: SmokeSession) =>
  Array.from(
    { length: s.screen.buffer.active.length },
    (_, i) => s.screen.buffer.active.getLine(i)?.translateToString(true) || '',
  ).join('\n');
async function ready(s: SmokeSession) {
  s.screen.onData((data) => s.term.write(data));
  for (let i = 0; i < 35; i++) {
    await wait(1000);
    const text = screen(s);
    if (/❯ No, exit/.test(text)) {
      s.term.write('\x1b[B');
      await wait(100);
      s.term.write('\r');
      continue;
    }
    if (/❯|›|Ask Codex/.test(text) && !text.includes('Quick safety check')) {
      await wait(2000);
      return;
    }
    if (s.status === 'exited')
      throw new Error('Native CLI exited before prompt: ' + text.slice(-2000));
  }
  throw new Error('Native prompt timed out');
}
async function submit(s: SmokeSession, text: string) {
  s.term.write(paste(text));
  await wait(150);
  s.term.write('\r');
}
async function until(check: () => boolean | Promise<boolean>, seconds = 100) {
  for (let i = 0; i < seconds; i++) {
    if (await check()) return;
    await wait(1000);
  }
  throw new Error('Synthetic reply timed out');
}
try {
  for (const provider of smokeProviders()) {
    const marker = 'PIKO_REMEMBER_' + randomUUID().replaceAll('-', '').slice(0, 10);
    const meta = await app.sessions.create({
      provider,
      projectId: project.id,
      cols: 140,
      rows: 44,
    });
    let s = app.sessions.get(meta.id);
    await ready(s);
    await submit(
      s,
      'Synthetic history check: remember the word ' +
        marker +
        '. Reply only READY_PIKO. Do not use tools, read or change files.',
    );
    await until(() => screen(s).split('READY_PIKO').length >= 3);
    await app.sessions.refreshHistory();
    if (!meta.canResume) throw new Error(meta.resumeUnavailableReason);
    await writeFile(join(root, provider + '-before.txt'), screen(s));
    const previousId = meta.nativeSessionId;
    // Restart the synthetic service too: proves persistence, not just PTY replay.
    await app.close();
    app = await createApp({ storage });
    const resumed = await app.sessions.resume({ id: meta.id, cols: 140, rows: 44 });
    s = app.sessions.get(meta.id);
    if (resumed.nativeSessionId !== previousId) throw new Error('Conversation identity changed');
    await ready(s);
    const before = (screen(s).match(new RegExp(marker, 'g')) || []).length;
    await submit(
      s,
      'What was the test word I asked you to remember earlier? Reply with that word only. Do not use tools.',
    );
    await until(() => (screen(s).match(new RegExp(marker, 'g')) || []).length > before);
    await writeFile(join(root, provider + '-resumed.txt'), screen(s));
    results.push({
      provider,
      exactIdPreserved: true,
      recallVerified: true,
      pikoRows: app.store.data.sessions.length,
    });
    app.sessions.close(meta.id);
    console.log(provider + ': saved conversation resumed and recalled its earlier message.');
  }
} finally {
  await app.close();
  console.log(JSON.stringify({ results, artifacts: root }));
}
