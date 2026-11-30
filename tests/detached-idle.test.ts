import test from 'node:test';
import assert from 'node:assert/strict';
import { DetachedIdle, DETACHED_GRACE_MS as grace } from '../server/detached-idle.ts';

test('launch without attach; last viewer starts a new grace period and a reconnect vetoes an in-flight expiry', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let release = 0;
  let resolveCheck: ((ok:boolean)=>void) | undefined;
  const idle = new DetachedIdle(() => new Promise<boolean>(r => { resolveCheck = r; }), () => { release++; });
  idle.touch();
  t.mock.timers.tick(grace-1);
  assert.equal(resolveCheck,undefined);
  t.mock.timers.tick(1);
  assert.equal(typeof resolveCheck,'function');
  const leave = idle.attach(), leaveSecond = idle.attach();
  resolveCheck!(true);
  await Promise.resolve();
  assert.equal(release,0);
  leave(); leave();
  t.mock.timers.tick(grace);
  assert.equal(idle.attached,true);
  leaveSecond();
  t.mock.timers.tick(grace);
  resolveCheck!(true);
  await Promise.resolve();
  assert.equal(release,1);
  idle.dispose();
});
