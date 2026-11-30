// Opt-in live regression: synthetic conversations only, no user sessions touched.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';
const root = await mkdtemp(join(tmpdir(), 'piko-activity-smoke-')),
  fixture = join(root, 'fixture');
await mkdir(fixture);
const app = await createApp({ storage: join(root, 'state') }),
  project = await app.store.addProject(fixture),
  results = [];
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const screen = (s: SmokeSession) => {
  const b = s.screen.buffer.active;
  return Array.from(
    { length: s.screen.rows },
    (_, i) => b.getLine(b.baseY + i)?.translateToString(true) || '',
  ).join('\n');
};
async function until(check: () => boolean | Promise<boolean>, label: string, limit = 45000) {
  const start = Date.now();
  while (Date.now() - start < limit) {
    if (await check()) return;
    await wait(100);
  }
  throw new Error(label + ' timed out');
}
async function submit(s: SmokeSession, text: string) {
  s.term.write(paste(text));
  await wait(150);
  s.term.write('\r');
}
try {
  for (const provider of smokeProviders()) {
    const info = await app.sessions.create({
        provider,
        projectId: project.id,
        cols: 100,
        rows: 36,
      }),
      s = app.sessions.get(info.id),
      events: (SmokeSession['activity']['state'] & { time: number })[] = [];
    s.screen.onData((data) => s.term.write(data));
    app.sessions.on('activity', (id, state) => {
      if (id === info.id) events.push({ time: Date.now(), ...state });
    });
    try {
      await wait(1200);
      await until(async () => {
        const text = screen(s);
        if (/Yes, I trust this folder/.test(text)) {
          if (/❯ No, exit/.test(text)) s.term.write('\x1b[B');
          await wait(150);
          s.term.write('\r');
          await wait(1000);
          return false;
        }
        return /❯|›/.test(text) && !text.includes('Quick safety check');
      }, 'native prompt');
      await wait(1500);
      assert.equal(s.activity.state.canInterrupt, false);
      assert.equal(await app.sessions.interrupt(info.id, s.activity.state.activityId), false);
      await submit(
        s,
        'Synthetic activity test only. Do not use tools, commands, files, or network. Give exactly 40 numbered short tips about organizing books, then say PIKO_ACTIVITY_DONE.',
      );
      await until(() => s.activity.state.canInterrupt, 'start event');
      const first = s.activity.state.activityId;
      await until(() => !s.activity.state.canInterrupt, 'completion event');
      assert.equal(s.status, 'live');
      assert.equal(await app.sessions.interrupt(info.id, first), false);
      await submit(
        s,
        'Second synthetic activity test. Do not use tools, commands, files, or network. Give 100 numbered short gardening tips, then say PIKO_SECOND_DONE.',
      );
      await until(() => s.activity.state.canInterrupt, 'second start event');
      const second = s.activity.state.activityId;
      assert.notEqual(first, second);
      assert.equal(await app.sessions.interrupt(info.id, first), false);
      await wait(1000);
      assert.equal(await app.sessions.interrupt(info.id, second), true);
      assert.equal(await app.sessions.interrupt(info.id, second), false, 'duplicate ignored');
      await wait(2500);
      assert.equal(s.status, 'live');
      assert.equal(s.activity.state.canInterrupt, false);
      const after = screen(s);
      assert.ok(
        /interrupt|stopped|cancelled|canceled/i.test(after) ||
          (provider === 'claude' && /❯\s*Second synthetic activity test/.test(after)),
        'native CLI confirms interruption or restores the early-cancelled prompt to its draft',
      );
      results.push({
        provider,
        idleBlocked: true,
        naturalCompletion: true,
        staleBlocked: true,
        interruptVerified: true,
        terminalSurvived: true,
        events,
      });
    } finally {
      await writeFile(join(root, provider + '-screen.txt'), screen(s), { mode: 0o600 });
      app.sessions.close(info.id);
    }
  }
} finally {
  await app.close();
  console.log(JSON.stringify({ results, artifacts: root }));
}
