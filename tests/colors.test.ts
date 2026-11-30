import test from 'node:test';
import assert from 'node:assert/strict';
import { ColourStream, mapRGB } from '../extension/panel/colors.ts';
test('partial SGR sequences survive every possible PTY chunk boundary', () => {
  const input = 'hello\x1b[38;2;40;150;240mworld\x1b[0m!';
  const expected = new ColourStream().convert(input);
  for (let i = 1; i < input.length; i++) {
    const f = new ColourStream();
    assert.equal(f.convert(input.slice(0, i)) + f.convert(input.slice(i)), expected);
  }
});
test('cursor controls, ordinary text and links are preserved', () => {
  const input = '\x1b[2J\x1b[5;10Htest\x1b[?25h\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\';
  assert.equal(new ColourStream().convert(input), input);
});
test('error, warning and success colours remain distinct', () => {
  const red = mapRGB(255, 0, 0),
    yellow = mapRGB(255, 220, 0),
    green = mapRGB(0, 255, 0);
  assert.notDeepEqual(red, yellow);
  assert.notDeepEqual(red, green);
  assert.notDeepEqual(yellow, green);
});
test('inverse message bands get a readable shared surface', () => {
  const out = new ColourStream().convert('\x1b[7mPrompt\x1b[27m');
  assert.match(out, /48;2;37;42;46mPrompt/);
  assert.ok(out.endsWith('\x1b[27;39;49m'));
});
