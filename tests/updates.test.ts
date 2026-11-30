import assert from 'node:assert/strict';
import test from 'node:test';
import { newer } from '../cli/updates.ts';
test('only offers a strictly newer numeric release', () => {
  assert.ok(newer('0.10.1','0.9.15'));
  assert.ok(!newer('0.9.15','0.10.1'));
  assert.ok(!newer('0.5.0','0.5.0'));
  assert.throws(() => newer('../bad','0.5.0'));
});
