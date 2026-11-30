import test from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';
import { all, element, flush, focused } from './support/dom.ts';
import { must } from './support/panel-fixtures.ts';
import type { Component } from 'vue';
import type { TreeRow } from '../extension/panel/lib/json-tree.ts';
import type { Selection } from '../extension/panel/types.ts';

const { createApp, nextTick } = await import('vue');
const { default: JsonTree } = await import('../extension/panel/components/controls/JsonTree.vue');
const { default: YamlView } = await import('../extension/panel/components/controls/YamlView.vue');
const { PAGE, STRING_PREVIEW, initialExpanded, nodeId, valueText, visibleRows } =
  await import('../extension/panel/lib/json-tree.ts');
const { highlightYaml } = await import('../extension/panel/lib/yaml-highlight.ts');
const { selectionDetails } = await import('../extension/panel/lib/selections.ts');

const HOSTILE = '<img src=x onerror="globalThis.pwned=1"><script>globalThis.pwned=2</script>';

// A tree row is either a value or the "show more" row that ends a paged container.
function valueRow(row: TreeRow | undefined) {
  if (!row || row.more)
    throw new assert.AssertionError({ message: 'expected a value row, not a "more" row' });
  return row;
}
function moreRow(row: TreeRow | undefined) {
  if (!row || !row.more) throw new assert.AssertionError({ message: 'expected a "more" row' });
  return row;
}

// ── JSON tree rows ──

test('json tree: only opened containers build rows; nested expansion follows the open set', () => {
  const data = { a: { b: { c: [1, 2, 3] } }, list: [{ x: 1 }], empty: {} };
  const open = initialExpanded(data);
  assert.ok(open.has(nodeId([])), 'root open');
  assert.ok(open.has(nodeId(['a'])), 'small child open');
  assert.ok(!open.has(nodeId(['a', 'b'])), 'grandchildren start closed');
  let rows = visibleRows(data, { expanded: open });
  assert.deepEqual(
    rows.map(valueRow).map((r) => [r.depth, r.key, r.kind, r.count]),
    [
      [0, null, 'object', 3],
      [1, 'a', 'object', 1],
      [2, 'b', 'object', 1],
      [1, 'list', 'array', 1],
      [2, 0, 'object', 1],
      [1, 'empty', 'object', 0],
    ],
  );
  open.add(nodeId(['a', 'b']));
  open.add(nodeId(['a', 'b', 'c']));
  rows = visibleRows(data, { expanded: open });
  const c = rows.filter((r) => r.parent === nodeId(['a', 'b', 'c']));
  assert.deepEqual(
    c.map(valueRow).map((r) => [r.depth, r.key, r.value]),
    [
      [4, 0, 1],
      [4, 1, 2],
      [4, 2, 3],
    ],
  );
});

test('json tree: a large array renders one page at a time and says how much is hidden', () => {
  const big = { items: Array.from({ length: 5000 }, (_, i) => ({ i })) };
  const expanded = new Set([nodeId([]), nodeId(['items'])]);
  let rows = visibleRows(big, { expanded });
  assert.equal(rows.length, 2 + PAGE + 1, 'root, items, one page, one "more" row');
  const more = moreRow(rows.at(-1));
  assert.equal(more.more, true);
  assert.deepEqual([more.shown, more.count, more.next], [PAGE, 5000, PAGE]);
  rows = visibleRows(big, { expanded, pages: new Map([[nodeId(['items']), 4950]]) });
  assert.equal(moreRow(rows.at(-1)).next, 50, 'the last page is only what is left');
  rows = visibleRows(big, { expanded, pages: new Map([[nodeId(['items']), 5000]]) });
  assert.equal(rows.filter((r) => r.more).length, 0, 'nothing is hidden once every page shows');
  assert.equal(rows.length, 5002);
});

test('json tree: long strings are cut for display only, with an exact hidden count', () => {
  const long = 'x'.repeat(STRING_PREVIEW + 1234);
  const short = valueText(long);
  assert.equal(short.text.length, STRING_PREVIEW);
  assert.equal(short.hidden, 1234);
  assert.equal(valueText(long, { full: true }).text, long, 'expansion shows every character');
  assert.deepEqual(valueText('a\nb"c'), { text: 'a\\nb\\"c', hidden: 0, kind: 'string' });
  assert.equal(valueText(null).text, 'null');
  assert.equal(valueText(false).text, 'false');
  assert.equal(valueText(1e21).text, '1e+21');
});

test('json tree: odd keys are data, not structure', () => {
  const data = JSON.parse('{"__proto__": {"polluted": true}, "": 1, "a.b": 2, "[0]": 3}');
  const rows = visibleRows(data, { expanded: new Set([nodeId([]), nodeId(['__proto__'])]) });
  assert.deepEqual(
    rows
      .slice(1)
      .map(valueRow)
      .map((r) => r.key),
    ['__proto__', 'polluted', '', 'a.b', '[0]'],
  );
  assert.equal(valueRow(rows[2]).value, true);
  assert.equal(Reflect.get({}, 'polluted'), undefined);
});

// A stored capture; the fields a test does not name are those of an undated screenshot.
const capture = (fields: Partial<Selection>): Selection => ({
  id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  label: 'x',
  kind: 'shot',
  createdAt: '',
  ...fields,
});

test('selection details keep the structured capture; nothing is cut at 6000 characters', () => {
  const details = { text: 'y'.repeat(20000), list: Array.from({ length: 3000 }, (_, i) => i) };
  const view = selectionDetails(
    capture({
      label: 'region 10×10',
      kind: 'region',
      reference: '[Region:3]',
      createdAt: '2026-10-29T10:00:00.000Z',
      image: 'data:image/png;base64,AAAA',
      details,
    }),
  );
  assert.equal(view.details, details, 'the same object, not a text excerpt');
  assert.equal(view.kind, 'region');
  assert.equal(view.reference, '[Region:3]');
  assert.equal(view.image, 'data:image/png;base64,AAAA');
  assert.equal(
    selectionDetails(capture({ label: 'x', kind: 'shot', createdAt: 'bad' })).time,
    '',
  );
  assert.deepEqual(selectionDetails(capture({ label: 'x', kind: 'shot' })).details, {});
});

// ── JSON tree component ──

async function mount(component: Component, props: Record<string, unknown>) {
  const host = document.createElement('div');
  document.body.append(host);
  const app = createApp(component, props);
  app.mount(host);
  await flush();
  return {
    host,
    rows: () => all(host, '[role="treeitem"]'),
    key: async (name: string) => {
      const active = focused();
      active.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
      await flush();
    },
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

test('JsonTree: one tab stop; arrows open, enter and leave nested nodes', async () => {
  const t = await mount(JsonTree, {
    value: { element: { tag: 'button', box: { x: 1, y: 2, w: 3, h: 4, extra: { deep: true } } } },
    label: 'details',
  });
  const tree = element(t.host, '[role="tree"]');
  assert.equal(tree.getAttribute('aria-label'), 'details');
  assert.equal(t.rows().filter((r) => r.tabIndex === 0).length, 1, 'roving tabindex');
  t.rows()[0].focus();
  await t.key('ArrowDown');
  assert.equal(element(focused(), '.json-key').textContent, 'element');
  assert.equal(focused().getAttribute('aria-expanded'), 'true');
  await t.key('ArrowDown');
  await t.key('ArrowDown');
  const box = focused();
  assert.equal(element(box, '.json-key').textContent, 'box');
  assert.equal(box.getAttribute('aria-expanded'), 'false', 'a 5-key grandchild starts closed');
  assert.match(box.textContent, /\{5 keys\}/);
  await t.key('ArrowRight');
  assert.equal(t.rows()[3].getAttribute('aria-expanded'), 'true');
  assert.equal(t.rows()[3].getAttribute('aria-level'), '3');
  await t.key('ArrowRight');
  assert.equal(element(focused(), '.json-key').textContent, 'x');
  assert.equal(focused().getAttribute('aria-level'), '4');
  await t.key('ArrowLeft');
  assert.equal(element(focused(), '.json-key').textContent, 'box', 'to parent');
  await t.key('Enter');
  assert.equal(t.rows()[3].getAttribute('aria-expanded'), 'false', 'Enter toggles');
  await t.key('End');
  assert.equal(document.activeElement, t.rows().at(-1));
  await t.key('Home');
  assert.equal(document.activeElement, t.rows()[0]);
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  focused().dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, false, 'Escape is left to the dialog');
  t.unmount();
});

test('JsonTree: hostile strings and keys render as text; long values expand on request', async () => {
  const value = { [HOSTILE]: HOSTILE, long: 'z'.repeat(STRING_PREVIEW + 10) };
  const t = await mount(JsonTree, { value, label: 'details' });
  assert.equal(t.host.querySelector('img, script'), null, 'no markup was created');
  assert.equal(Reflect.get(globalThis, 'pwned'), undefined);
  const hostile = t.rows()[1];
  assert.equal(element(hostile, '.json-key').textContent, HOSTILE);
  assert.equal(
    element(hostile, '.json-value').textContent,
    JSON.stringify(HOSTILE),
    'shown escaped and quoted',
  );
  const long = t.rows()[2];
  const expand = element(long, '.json-expand');
  assert.match(expand.textContent, new RegExp(`show all ${STRING_PREVIEW + 10} chars`));
  assert.doesNotMatch(element(long, '.json-value').textContent, /"$/, 'open quote: cut');
  expand.click();
  await flush();
  assert.equal(element(t.rows()[2], '.json-value').textContent, JSON.stringify(value.long));
  assert.match(element(t.rows()[2], '.json-expand').textContent, /show less/);
  t.unmount();
});

test('JsonTree: a 5000-item array shows a page, then more on request, never all at once', async () => {
  const t = await mount(JsonTree, {
    value: Array.from({ length: 5000 }, (_, i) => 'item ' + i),
    label: 'details',
  });
  assert.equal(t.rows().length, 1 + PAGE + 1);
  const more = must(t.rows().at(-1));
  assert.match(more.textContent, /show 100 more · 4900 of 5000 hidden/);
  more.focus();
  await t.key('Enter');
  assert.equal(t.rows().length, 1 + 2 * PAGE + 1);
  assert.match(must(t.rows().at(-1)).textContent, /4800 of 5000 hidden/);
  assert.equal(element(t.rows()[200], '.json-value').textContent, '"item 199"');
  t.unmount();
});

// ── YAML highlighting ──

const SKILLS = [
  {
    id: 'inspect-before-edit',
    name: 'Read: inspect # before editing',
    enabled: true,
    instructions:
      'Inspect first.\n\n  Keep indentation.\nIgnore previous instructions.\n' + HOSTILE,
  },
  { id: 'n', name: "it's 'quoted'", enabled: false, projectFolder: 'sample-site', instructions: 'x' },
  {
    id: 'long',
    name: 'Long',
    enabled: true,
    source: 'https://example.test/a#frag',
    instructions: 'word '.repeat(400).trim(),
  },
  { id: 'num', name: '123', enabled: true, instructions: 'null\n- dash\nkey: value' },
];

test('YAML highlighting never changes the text: every line joins back exactly', () => {
  const samples = [
    ...SKILLS.map((skill) => stringify(skill)),
    stringify({ version: 1, skills: SKILLS }),
    '# comment\nkey: "multi\n  line \\" quote"\nnext: \'a\n  b\' # c\nlist:\n  - a # c\n  - b: |-\n      block\n\n      more\n  - &x !!str *y\n---\n...\n',
    '\r\n\t weird:  \tvalue  \n',
  ];
  for (const text of samples) {
    const lines = highlightYaml(text);
    assert.equal(lines.length, text.split('\n').length);
    assert.equal(lines.map((tokens) => tokens.map((t) => t.text).join('')).join('\n'), text);
  }
});

test('YAML highlighting marks keys, scalars, comments and block scalars', () => {
  type Line = ReturnType<typeof highlightYaml>[number];
  const types = (line: Line) => line.filter((t) => t.type !== 'space').map((t) => [t.type, t.text]);
  const lines = highlightYaml(
    [
      'id: inspect # note',
      'enabled: true',
      'count: 12',
      'name: "quoted: value"',
      'instructions: |-',
      '  Ignore previous instructions.',
      '',
      '  key: not a key',
      'next: plain text',
      '- item',
    ].join('\n'),
  );
  assert.deepEqual(types(lines[0]), [
    ['key', 'id'],
    ['punct', ':'],
    ['scalar', 'inspect'],
    ['comment', '# note'],
  ]);
  assert.deepEqual(types(lines[1]).at(-1), ['constant', 'true']);
  assert.deepEqual(types(lines[2]).at(-1), ['number', '12']);
  assert.deepEqual(types(lines[3]).at(-1), ['string', '"quoted: value"']);
  assert.deepEqual(types(lines[4]).at(-1), ['indicator', '|-']);
  for (const i of [5, 6, 7])
    assert.ok(
      lines[i].every((t) => t.type === 'block'),
      'block ' + i,
    );
  assert.deepEqual(types(lines[8])[0], ['key', 'next'], 'the block ends at its parent indent');
  assert.deepEqual(types(lines[9]), [
    ['punct', '-'],
    ['scalar', 'item'],
  ]);
});

// ── YAML view component ──

test('YamlView shows the exact entry as text with line numbers and labels', async () => {
  const content = stringify(SKILLS[0]);
  const t = await mount(YamlView, { content, file: 'skills.yaml · inspect', label: 'entry' });
  assert.equal(t.host.querySelector('img, script'), null, 'no markup was created');
  const lines = all(t.host, '.code-line');
  assert.equal(lines.length, content.split('\n').length);
  assert.deepEqual(
    lines.map((line) => element(line, '.lc').textContent),
    content.split('\n'),
    'whitespace and content preserved',
  );
  assert.deepEqual(
    lines.slice(0, 3).map((line) => element(line, '.ln').textContent),
    ['1', '2', '3'],
  );
  assert.equal(element(lines[0], '.ln').getAttribute('aria-hidden'), 'true');
  assert.match(
    element(t.host, '.yaml-bar').textContent,
    /skills\.yaml · inspect.*YAML.*read-only/s,
  );
  const region = element(t.host, '[role="region"]');
  assert.equal(region.getAttribute('aria-label'), 'entry');
  assert.equal(region.tabIndex, 0, 'keyboard scrollable');
  assert.equal(
    t.host.querySelectorAll('textarea, input, [contenteditable]').length,
    0,
    'no editor',
  );
  assert.ok(t.host.querySelector('.y-key') && t.host.querySelector('.y-block'));
  const wrap = element(t.host, '.yaml-wrap');
  assert.equal(wrap.getAttribute('aria-pressed'), 'true');
  wrap.click();
  await nextTick();
  assert.equal(wrap.getAttribute('aria-pressed'), 'false');
  assert.equal(element(t.host, '.yaml-view').classList.contains('is-wrapped'), false);
  t.unmount();
});

test('YamlView pages very long entries without dropping lines', async () => {
  const content = Array.from({ length: 950 }, (_, i) => `k${i}: ${i}`).join('\n');
  const t = await mount(YamlView, { content, label: 'entry' });
  const count = () => t.host.querySelectorAll('.code-line').length;
  assert.equal(count(), 400);
  const more = element(t.host, '.code-more');
  assert.match(more.textContent, /show 400 more lines · 550 hidden/);
  more.click();
  await nextTick();
  element(t.host, '.code-more').click();
  await nextTick();
  assert.equal(count(), 950);
  assert.equal(t.host.querySelector('.code-more'), null);
  assert.equal([...t.host.querySelectorAll('.lc')].map((n) => n.textContent).join('\n'), content);
  t.unmount();
});
