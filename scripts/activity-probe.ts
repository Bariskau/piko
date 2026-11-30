// Synthetic native CLI rendering probe; never attaches to user conversations.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';
const root = await mkdtemp(join(tmpdir(), 'piko-activity-probe-'));
const fixture = join(root, 'fixture');
await mkdir(fixture);
const app = await createApp({ storage: join(root, 'state') }),
  project = await app.store.addProject(fixture);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function visible(s: SmokeSession) {
  const b = s.screen.buffer.active;
  return Array.from(
    { length: s.screen.rows },
    (_, i) => b.getLine(b.baseY + i)?.translateToString(true) || '',
  ).join('\n');
}
try {
  for (const provider of smokeProviders()) {
    const info = await app.sessions.create({
        provider,
        projectId: project.id,
        cols: 100,
        rows: 36,
      }),
      s = app.sessions.get(info.id);
    s.screen.onData((data) => s.term.write(data));
    const frames = [];
    let prior = '',
      submitted = false,
      submittedAt = 0;
    for (let i = 0; i < 400; i++) {
      await wait(100);
      const text = visible(s);
      if (text !== prior) {
        frames.push({
          ms: i * 100,
          cursor: { x: s.screen.buffer.active.cursorX, y: s.screen.buffer.active.cursorY },
          text,
        });
        prior = text;
      }
      if (!submitted) {
        if (i % 10 === 0 && /Yes, I trust this folder/.test(text)) {
          if (/❯ No, exit/.test(text)) s.term.write('\x1b[B');
          await wait(150);
          s.term.write('\r');
          continue;
        }
        if (i > 30 && /❯|›/.test(text) && !text.includes('Quick safety check')) {
          s.term.write(
            paste(
              'Synthetic terminal rendering test only. Do not use tools, commands, files or network. Write a numbered list of exactly 60 short tips for organizing books, then finish with PIKO_ACTIVITY_DONE.',
            ),
          );
          await wait(150);
          s.term.write('\r');
          submitted = true;
          submittedAt = i;
        }
      } else if (i - submittedAt > 250) break;
    }
    await writeFile(join(root, provider + '.json'), JSON.stringify(frames, null, 2), {
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        provider,
        submitted,
        frames: frames.length,
        path: join(root, provider + '.json'),
      }),
    );
    app.sessions.close(info.id);
  }
} finally {
  await app.close();
}
