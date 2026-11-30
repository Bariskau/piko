import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, readdir } from 'node:fs/promises';
import { parse as parseJs, parseExpression } from '@babel/parser';
import type { CallExpression, File, Node, OptionalCallExpression } from '@babel/types';
import { parse as parseHtml } from '@vue/compiler-dom';
import type {
  AttributeNode,
  DirectiveNode,
  ElementNode,
  ExpressionNode,
  RootNode,
  TemplateChildNode,
  TextNode,
} from '@vue/compiler-dom';
import { parse as parseSfc, type SFCDescriptor } from '@vue/compiler-sfc';

const root = new URL('../', import.meta.url);
const read = (name: string) => readFile(new URL(name, root), 'utf8');
async function files(directory: string, pattern: RegExp): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(new URL(directory, root), { withFileTypes: true })) {
    const name = directory + entry.name;
    if (entry.isDirectory()) found.push(...(await files(name + '/', pattern)));
    else if (pattern.test(name)) found.push(name);
  }
  return found.sort();
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function record(value: unknown, what: string): Record<string, unknown> {
  assert.ok(isRecord(value), what + ' is an object');
  return value;
}
const json = async (name: string) => record(JSON.parse(await read(name)), name);

// Every panel source: TypeScript modules and SFCs (script setup AST + template AST).
const PANEL = 'extension/panel/';
const panel = (name: string) => PANEL + name;
const script = (code: string) => parseJs(code, { sourceType: 'module', plugins: ['typescript'] });
interface Source {
  code: string;
  ast: File | null;
  descriptor: SFCDescriptor | null;
  template: RootNode | null;
}
const sourceNames = await files(PANEL, /\.(ts|vue)$/);
const sources = new Map<string, Source>();
for (const name of sourceNames) {
  const code = await read(name);
  if (!name.endsWith('.vue')) {
    sources.set(name, { code, ast: script(code), descriptor: null, template: null });
    continue;
  }
  const { descriptor, errors } = parseSfc(code, { filename: name });
  assert.deepEqual(errors, [], name);
  sources.set(name, {
    code,
    descriptor,
    template: descriptor.template?.ast ?? null,
    ast: descriptor.scriptSetup ? script(descriptor.scriptSetup.content) : null,
  });
}
function source(name: string): Source {
  const found = sources.get(name);
  assert.ok(found, name + ' exists');
  return found;
}
function program(name: string): File {
  const { ast } = source(name);
  assert.ok(ast, name + ' has a script');
  return ast;
}
const components = sourceNames.filter((name) => name.endsWith('.vue'));
const API = panel('api.ts');
const ICONS = panel('lib/icons.ts');
const TERMINAL_SLOT = panel('stores/terminal.ts');
// UI code: everything except the transport (api.ts) and the xterm wrapper and its colours.
const uiNames = sourceNames.filter(
  (name) => ![API, panel('terminal.ts'), panel('colors.ts')].includes(name),
);
const mock = parseJs(await read('tests/fixtures/frontend-mock-api.js'), { sourceType: 'module' });
const htmlErrors: string[] = [];
const html = parseHtml((await read('extension/panel.html')).replace(/^<!doctype html>\s*/i, ''), {
  onError: (error) => htmlErrors.push(error.message),
});
// The shared stylesheet plus every component's own <style> block.
const css = [
  await read(panel('style.css')),
  ...components.flatMap((name) => source(name).descriptor?.styles.map((s) => s.content) ?? []),
].join('\n');

// ── script helpers (Babel AST) ──
const SKIP = new Set([
  'loc',
  'start',
  'end',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
]);
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
function* walk(node: Node): Generator<Node> {
  yield node;
  const entries: [string, unknown][] = Object.entries(node);
  for (const [key, value] of entries) {
    if (SKIP.has(key)) continue;
    const children: unknown[] = Array.isArray(value) ? value : [value];
    for (const child of children) if (isNode(child)) yield* walk(child);
  }
}
const walked = new Map<string, Node[]>();
function nodesOf(name: string): Node[] {
  let list = walked.get(name);
  if (!list) {
    const { ast } = source(name);
    list = ast ? [...walk(ast.program)] : [];
    walked.set(name, list);
  }
  return list;
}
const nodes = (names: string[]) =>
  names.flatMap((name) => nodesOf(name).map((node) => ({ name, node })));
type Call = CallExpression | OptionalCallExpression;
const isCallNode = (node: Node): node is Call =>
  node.type === 'CallExpression' || node.type === 'OptionalCallExpression';
const member = (node: Node) =>
  node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression' ? node : null;
function memberName(node: Node): string | null {
  const m = member(node);
  if (!m) return null;
  if (!m.computed) return m.property.type === 'Identifier' ? m.property.name : null;
  return m.property.type === 'StringLiteral' ? m.property.value : null;
}
const isIdentifier = (node: Node, name: string) => node.type === 'Identifier' && node.name === name;
function isMember(node: Node, object: string | null, property: string) {
  const m = member(node);
  return !!m && memberName(m) === property && (object === null || isIdentifier(m.object, object));
}
const isCall = (node: Node, object: string | null, property: string): node is Call =>
  isCallNode(node) && isMember(node.callee, object, property);
const calleeName = (node: Call) => (node.callee.type === 'Identifier' ? node.callee.name : null);
function keyName(node: Node): string | null {
  if (node.type !== 'ObjectProperty' && node.type !== 'ObjectMethod') return null;
  if (node.key.type === 'Identifier') return node.key.name;
  return node.key.type === 'StringLiteral' ? node.key.value : null;
}
const declares = (node: Node, name: string) =>
  node.type === 'VariableDeclarator' && isIdentifier(node.id, name) ? (node.init ?? null) : null;
// The string a property holds, in an object literal: { key: 'value' }.
const stringProps = (node: Node, key: string): string[] =>
  node.type === 'ObjectExpression'
    ? node.properties.flatMap((p) =>
        p.type === 'ObjectProperty' && keyName(p) === key && p.value.type === 'StringLiteral'
          ? [p.value.value]
          : [],
      )
    : [];
// The string literals an expression can evaluate to: a ? 'x' : 'y', table[k] || 'z'.
const literals = (node: Node | null | undefined): string[] =>
  !node
    ? []
    : node.type === 'StringLiteral'
    ? [node.value]
    : node.type === 'ConditionalExpression'
      ? [...literals(node.consequent), ...literals(node.alternate)]
      : node.type === 'LogicalExpression'
        ? [...literals(node.left), ...literals(node.right)]
        : [];

// ── template helpers (compiler-dom AST) ──
// compiler-dom NodeTypes, compared by value so only the node types are imported.
const ELEMENT = 1,
  TEXT = 2,
  INTERPOLATION = 5,
  ATTRIBUTE = 6,
  DIRECTIVE = 7;
type Prop = AttributeNode | DirectiveNode;
const isElement = (node: TemplateChildNode): node is ElementNode => node.type === ELEMENT;
const isText = (node: TemplateChildNode): node is TextNode => node.type === TEXT;
const isAttribute = (prop: Prop): prop is AttributeNode => prop.type === ATTRIBUTE;
const isDirective = (prop: Prop): prop is DirectiveNode => prop.type === DIRECTIVE;
const expression = (node: ExpressionNode | undefined) =>
  node && 'content' in node ? node.content : undefined;
function* elements(node: { children: TemplateChildNode[] }): Generator<ElementNode> {
  for (const child of node.children) {
    if (!isElement(child)) continue;
    yield child;
    yield* elements(child);
  }
}
const childElements = (element: ElementNode) => element.children.filter(isElement);
function attr(element: ElementNode, name: string): string | undefined {
  const prop = element.props.filter(isAttribute).find((p) => p.name === name);
  return prop ? (prop.value?.content ?? '') : undefined;
}
const directives = (element: ElementNode) => element.props.filter(isDirective);
const directive = (element: ElementNode, name: string, arg?: string) =>
  directives(element).find(
    (d) => d.name === name && (arg === undefined || expression(d.arg) === arg),
  );
const bound = (element: ElementNode, name: string) =>
  expression(directive(element, 'bind', name)?.exp);
const listener = (element: ElementNode, event: string) =>
  expression(directive(element, 'on', event)?.exp);
const has = (element: ElementNode, name: string) =>
  attr(element, name) !== undefined || bound(element, name) !== undefined;
const classes = (element: ElementNode) => (attr(element, 'class') ?? '').split(/\s+/);
const label = (element: ElementNode) =>
  attr(element, 'id') || attr(element, 'class') || element.tag;
function elementsOf(name: string): ElementNode[] {
  const { template } = source(name);
  return template ? [...elements(template)] : [];
}
const templateElements = (names: string[]) =>
  names.flatMap((name) => elementsOf(name).map((el) => ({ name, el })));
function byId(name: string, id: string): ElementNode {
  const found = elementsOf(name).find((el) => attr(el, 'id') === id);
  assert.ok(found, `${name} has #${id}`);
  return found;
}
function byTag(name: string, tag: string): ElementNode {
  const found = elementsOf(name).filter((el) => el.tag === tag);
  assert.equal(found.length, 1, `${name} has one <${tag}>`);
  return found[0];
}
const hasText = (element: ElementNode): boolean =>
  element.children.some((child) =>
    isText(child)
      ? child.content.trim().length > 1
      : child.type === INTERPOLATION ||
        (isElement(child) && attr(child, 'aria-hidden') !== 'true' && hasText(child)),
  );
// Every string the UI can produce: script literals, template text and template expressions.
const strings = (names: string[]) =>
  names.flatMap((name) =>
    [
      ...nodesOf(name).flatMap((node) =>
        node.type === 'StringLiteral'
          ? [node.value]
          : node.type === 'TemplateElement'
            ? [node.value.cooked ?? '']
            : [],
      ),
      ...elementsOf(name).flatMap((el) => [
        ...el.props.map((p) =>
          isAttribute(p) ? (p.value?.content ?? '') : (expression(p.exp) ?? ''),
        ),
        ...el.children.filter(isText).map((c) => c.content),
      ]),
    ].map((value) => ({ name, value })),
  );
const rule = (selector: string) =>
  css.match(new RegExp(selector.replaceAll('.', '\\.') + '\\s*\\{([^}]*)\\}'))?.[1] ?? '';
function apiKeys(ast: File): string[] {
  for (const node of walk(ast.program)) {
    const init = declares(node, 'api');
    if (init?.type === 'ObjectExpression')
      return init.properties.flatMap((p) => keyName(p) ?? []).sort();
  }
  return assert.fail('no api object');
}

test('every view is a typed Vue SFC with <script setup> and a template; the imperative UI is gone', async () => {
  assert.ok(components.length >= 30, 'the UI is split into components');
  for (const name of components) {
    const { descriptor } = source(name);
    assert.ok(descriptor, name + ' is an SFC');
    assert.equal(descriptor.scriptSetup?.lang, 'ts', name + ' uses <script setup lang="ts">');
    assert.equal(descriptor.script, null, name + ' has no options-API script');
    assert.ok(descriptor.template, name + ' has a template');
  }
  for (const gone of ['web', 'extension/panel.js', panel('PanelShell.vue')])
    await assert.rejects(() => access(new URL(gone, root)), { code: 'ENOENT' }, gone);
  for (const { name, node } of nodes(uiNames)) {
    if (node.type === 'ImportDeclaration' && node.source.value === 'vue')
      for (const specifier of node.specifiers)
        assert.ok(
          !(
            specifier.type === 'ImportSpecifier' &&
            specifier.imported.type === 'Identifier' &&
            ['h', 'createVNode', 'render', 'compile'].includes(specifier.imported.name)
          ),
          `${name} imports a render helper instead of using a template`,
        );
    if (name.endsWith('.vue')) assert.notEqual(keyName(node), 'render', name + ' render()');
    for (const method of ['createElement', 'replaceChildren', 'appendChild', 'insertBefore'])
      assert.ok(!isCall(node, null, method), `${name} builds DOM with ${method}`);
    assert.ok(!isMember(node, null, 'textContent'), name + ' writes textContent');
  }
  for (const { name, el } of templateElements(components))
    assert.equal(directive(el, 'html'), undefined, name + ' uses v-html');
  assert.ok(source(panel('App.vue')).code.length < 4000, 'App.vue is a shell, not the whole UI');
});

test('the shell parses cleanly, mounts one module entry and loads only local assets', () => {
  assert.deepEqual(htmlErrors, []);
  const all = [...elements(html)];
  assert.deepEqual(
    all.filter((e) => e.tag === 'script').map((s) => [attr(s, 'type'), attr(s, 'src')]),
    [['module', './panel/main.ts']],
  );
  for (const element of all)
    for (const prop of element.props)
      assert.doesNotMatch(prop.name, /^on/i, `inline ${prop.name} handler`);
  assert.ok(
    all.some((e) => attr(e, 'id') === 'panel'),
    'the mount root exists',
  );
  assert.ok(
    nodes([panel('main.ts')]).some(
      ({ node }) => isCall(node, null, 'mount') && literals(node.arguments[0]).includes('#panel'),
    ),
    'main.ts mounts the panel into it',
  );
  const external = /^(https?:)?\/\/|fonts\.googleapis|cdn\./i;
  for (const element of all)
    for (const name of ['src', 'href'])
      assert.doesNotMatch(attr(element, name) ?? '', external, 'panel.html ' + name);
  for (const { name, value } of strings(uiNames))
    assert.doesNotMatch(value, external, name + ': ' + value);
  // Bare imports: the pinned UI packages only. The editor and the icon set each have one owner.
  const packages =
    /^(vue|zod|@xterm\/xterm(\/css\/xterm\.css)?|@xterm\/addon-fit|@codemirror\/[a-z-]+|@lezer\/highlight)$/;
  for (const { name, node } of nodes(sourceNames)) {
    if (node.type !== 'ImportDeclaration') continue;
    const from = node.source.value;
    if (/^\.\.?\//.test(from)) continue;
    if (/^pixelarticons\/svg\/[a-z0-9-]+\.svg\?inline$/.test(from)) assert.equal(name, ICONS);
    else assert.match(from, packages, `${name} imports ${from}`);
    if (/^@(codemirror|lezer)\//.test(from))
      assert.equal(name, panel('components/controls/YamlEditor.vue'), `${name} imports ${from}`);
  }
  assert.doesNotMatch(
    css,
    /(src|href)=["']https?:|@import|fonts\.googleapis|cdn\.|url\(\s*["']?(https?:)?\/\//i,
    'styles must not reference external assets',
  );
});

test('external content is never parsed as HTML', () => {
  for (const { name, node } of nodes(sourceNames)) {
    const property = memberName(node);
    assert.ok(property !== 'innerHTML' && property !== 'outerHTML', `${name} uses ${property}`);
    assert.ok(
      !isCall(node, null, 'insertAdjacentHTML') &&
        !isCall(node, 'document', 'write') &&
        !isCall(node, 'document', 'writeln'),
      name,
    );
  }
});

test('the panel hosts the chat itself, once per connection; no iframe, and every offline state says what to do', () => {
  for (const { name, el } of templateElements(components))
    assert.ok(!['iframe', 'frame', 'webview', 'object', 'embed'].includes(el.tag), name + ' embeds');
  const PANEL_VUE = panel('Panel.vue');
  // Mounted only with a connection, hidden (not torn down) while reconnecting, and rebuilt only
  // when the connection itself changes.
  const chat = byTag(PANEL_VUE, 'ConnectedChat');
  assert.equal(expression(directive(chat, 'if')?.exp), 'state.connection');
  assert.equal(expression(directive(chat, 'show')?.exp), 'state.connected');
  assert.equal(bound(chat, 'key'), 'state.generation');
  const app = byTag(panel('ConnectedChat.vue'), 'App');
  assert.deepEqual(app.props, [], 'the app is never re-keyed or toggled inside a connection');
  const created = nodes(sourceNames).filter(
    ({ node }) => isCallNode(node) && calleeName(node) === 'createPiko',
  );
  assert.deepEqual(
    created.map(({ name }) => name),
    [panel('ConnectedChat.vue')],
    'one store per connected chat',
  );

  const offline = byTag(PANEL_VUE, 'main');
  assert.equal(expression(directive(offline, 'if')?.exp), '!state.connected');
  const notices = nodesOf(PANEL_VUE).flatMap((node) => {
    const [title] = stringProps(node, 'title');
    const [hint] = stringProps(node, 'hint');
    return title ? [{ title, hint: hint ?? '' }] : [];
  });
  assert.ok(notices.length >= 6, 'connecting, reconnecting, waiting, bridge, rejected, unknown');
  for (const { title, hint } of notices) assert.ok(hint.length > 20, title + ' has a next step');
  const heading = byId(PANEL_VUE, 'connection-title');
  assert.equal(attr(heading, 'aria-live'), 'polite', 'state changes are announced');
  const buttons = [...elements(offline)].filter((el) => el.tag === 'button');
  assert.deepEqual(buttons.map((el) => listener(el, 'click')).sort(), [
    'controller.retryNow()',
    'copy',
  ]);
  for (const button of buttons)
    assert.ok(attr(button, 'aria-label') || hasText(button), 'offline actions are named');
});

test('home and offline mascots are the local Piko head image, not the old generated pixel grid', () => {
  const mascot = byId(panel('components/home/HomeView.vue'), 'mascot');
  assert.equal(mascot.tag, 'img');
  assert.deepEqual(
    ['class', 'src', 'alt', 'width', 'height'].map((name) => attr(mascot, name)),
    ['mascot', '/piko-mascot.svg', '', '72', '54'],
  );
  // The offline card shows the same decorative image.
  const sprite = byTag(panel('Panel.vue'), 'img');
  assert.deepEqual([attr(sprite, 'src'), attr(sprite, 'alt')], ['/piko-mascot.svg', '']);
  for (const { name, node } of nodes(sourceNames))
    assert.ok(!(node.type === 'Identifier' && /MASCOT/.test(node.name)), name);
  for (const { name, value } of strings(uiNames))
    assert.doesNotMatch(value, /MASCOT|px-/, name + ' has no generated mascot cells');
  assert.doesNotMatch(css, /\.px-|grid-template-columns:repeat\(12,6px\)/, 'no mascot grid CSS');
});

test('confirmations use the in-page dialog; source startup changes are confirmed and send confirm:true', () => {
  for (const { name, node } of nodes(sourceNames)) {
    if (!isCallNode(node)) continue;
    assert.ok(
      !['confirm', 'alert', 'prompt'].includes(calleeName(node) ?? ''),
      `${name} calls ${calleeName(node)}`,
    );
    for (const owner of ['window', 'globalThis'])
      for (const dialog of ['confirm', 'alert', 'prompt'])
        assert.ok(!isCall(node, owner, dialog), name);
  }
  for (const { name, el } of templateElements(components))
    assert.ok(
      !directives(el).some((d) =>
        /\b(window\.)?(confirm|alert|prompt)\(/.test(expression(d.exp) ?? ''),
      ),
      name,
    );
  assert.equal(
    elementsOf(panel('App.vue')).filter((el) => el.tag === 'ConfirmationDialog').length,
    1,
    'one in-page confirmation dialog',
  );
  // guide, check and inspect only read; every other source action changes how the app starts.
  const READS = ['inspect', 'guide', 'check'];
  const change = (node: Node) => {
    if (!isCall(node, 'api', 'source')) return null;
    const [action] = literals(node.arguments[1]);
    return action && !READS.includes(action) ? { action, options: node.arguments[2] } : null;
  };
  const confirmed = new Set<Node>();
  for (const { node } of nodes(uiNames)) {
    if (!isCallNode(node) || calleeName(node) !== 'sourceAction') continue;
    const send = node.arguments.at(-1);
    assert.ok(send, 'sourceAction takes the request last');
    for (const inner of walk(send)) {
      const found = change(inner);
      if (!found) continue;
      assert.ok(
        found.options?.type === 'ObjectExpression' &&
          found.options.properties.some(
            (p) =>
              p.type === 'ObjectProperty' &&
              keyName(p) === 'confirm' &&
              p.value.type === 'BooleanLiteral' &&
              p.value.value,
          ),
        found.action + ' sends confirm:true',
      );
      confirmed.add(inner);
    }
  }
  const changes = nodes(uiNames).flatMap(({ node }) => {
    const found = change(node);
    return found ? [{ node, action: found.action }] : [];
  });
  assert.deepEqual(changes.map(({ action }) => action).sort(), ['docker', 'local', 'stop']);
  for (const { node, action } of changes)
    assert.ok(confirmed.has(node), action + ' goes through a confirmation');
  assert.match(
    source(panel('stores/source.ts')).code,
    /if \(!\(await confirm\.confirm\(confirmation\)\)\) return;/,
  );
});

test('the auth token stays inside the transport and is never logged', () => {
  const CONNECTION = panel('connection.ts');
  for (const { name, node } of nodes(sourceNames)) {
    assert.ok(!isMember(node, 'location', 'hash'), name + ' reads location.hash');
    const m = member(node);
    assert.ok(!(m && isIdentifier(m.object, 'console')), name + ' logs');
    // connection.ts validates it and compares it; only api.ts sends it.
    if (name === CONNECTION || !m || memberName(m) !== 'token') continue;
    assert.ok(
      !isIdentifier(m.object, 'connection') && memberName(m.object) !== 'connection',
      name + ' reads the connection token',
    );
  }
  for (const { name, value } of strings(sourceNames.filter((name) => name !== API)))
    assert.doesNotMatch(value, /authorization|bearer/i, name);
});

test('every button has an accessible name; icon buttons have a label and a title', () => {
  for (const { name, el } of templateElements(components)) {
    if (el.tag !== 'button') continue;
    assert.ok(
      attr(el, 'aria-label') || bound(el, 'aria-label') || hasText(el),
      `${name}: button needs a label (${label(el)})`,
    );
  }
  const PANEL_LIST = 'components/conversations/ConversationsPanel.vue';
  const icons = {
    'settings-button': 'components/TopBar.vue',
    'conversations-button': 'components/TopBar.vue',
    'more-button': 'components/SessionMenu.vue',
    'new-chat-button': 'components/NewChatMenu.vue',
    'error-dismiss': 'components/ErrorBar.vue',
    'flash-dismiss': 'components/FlashNotice.vue',
    'browser-notice-dismiss': 'components/terminal/BrowserNotice.vue',
    'settings-close': 'components/settings/SettingsDrawer.vue',
    'selection-close': 'components/dialogs/SelectionDialog.vue',
    'sessions-close': PANEL_LIST,
    'sessions-new': PANEL_LIST,
  };
  for (const [id, name] of Object.entries(icons)) {
    const button = byId(panel(name), id);
    assert.ok(attr(button, 'aria-label'), id + ' label');
    assert.ok(attr(button, 'title') || bound(button, 'title'), id + ' title');
    assert.equal(attr(button, 'type'), 'button', id + ' never submits');
  }
  for (const id of ['sessions-prev', 'sessions-next'])
    assert.ok(attr(byId(panel(PANEL_LIST), id), 'aria-label'), id + ' label');
  assert.equal(
    attr(byId(panel('components/NewChatMenu.vue'), 'new-chat-button'), 'aria-label'),
    'New chat',
  );
  assert.equal(
    attr(byId(panel('components/TopBar.vue'), 'conversations-button'), 'aria-label'),
    'Conversations',
  );
  for (const { name, value } of strings(uiNames))
    assert.doesNotMatch(value, /preview-button/, name + ' binds no preview icon');
});

test('ARIA references point at elements that exist', () => {
  const all = templateElements(components);
  const ids = new Set(all.flatMap(({ el }) => attr(el, 'id') ?? []));
  let checked = 0;
  for (const { name, el } of all)
    for (const relation of ['aria-controls', 'aria-labelledby', 'aria-describedby'])
      for (const id of (attr(el, relation) ?? '').split(/\s+/).filter(Boolean)) {
        assert.ok(ids.has(id), `${name}: ${relation}="${id}" has no target`);
        checked++;
      }
  assert.ok(checked >= 12, 'menus, dialogs and drawers are wired to their triggers and titles');
});

test('Conversations replace History; New chat replaces the persistent engine picker', () => {
  for (const gone of [
    'components/EngineMenu.vue',
    'components/history/HistoryDrawer.vue',
    'components/history/HistoryFilter.vue',
    'components/history/HistoryRow.vue',
  ])
    assert.ok(!sources.has(panel(gone)), gone + ' is removed');
  // No visible History label or tooltip remains (git history in project copy is about git).
  for (const { name, value } of strings(uiNames))
    assert.doesNotMatch(
      value.replace(/git history/g, ''),
      /\bhistory\b|history-button|engine-button/i,
      name + ': ' + value,
    );
  // The top bar, in order: Conversations, project, source badge, New chat, settings, overflow.
  const TOP_BAR = panel('components/TopBar.vue');
  assert.deepEqual(childElements(byTag(TOP_BAR, 'header')).map(label), [
    'conversations-button',
    'ProjectMenu',
    'SourceBadge',
    'topbar-spacer',
    'NewChatMenu',
    'icon-group',
  ]);
  const trigger = byId(TOP_BAR, 'conversations-button');
  assert.equal(listener(trigger, 'click'), 'overlays.toggleConversations()');
  assert.ok(bound(trigger, 'aria-expanded'), 'the trigger reports whether the drawer is open');
  // Every launch names its provider; nothing starts a chat with an implicit default engine.
  const launchComponents = new Set<string>();
  for (const { name, node } of nodes(uiNames)) {
    if (!isCallNode(node) || memberName(node.callee) !== 'startSession') continue;
    const [options] = node.arguments;
    assert.ok(
      options?.type === 'ObjectExpression' &&
        options.properties.some((p) => keyName(p) === 'provider'),
      name + ': startSession without an explicit provider',
    );
    launchComponents.add(name);
  }
  assert.deepEqual(launchComponents, new Set([panel('components/home/HomeView.vue'), panel('components/NewChatMenu.vue')]));
  const status = elementsOf(panel('components/terminal/TerminalStatus.vue'));
  const restart = status.map((el) => listener(el, 'click')).find((handler) => handler?.includes('session.startSession('));
  assert.match(restart ?? '', /session\.startSession\(\{\s*provider:\s*current\.provider,\s*projectId:\s*current\.projectId\s*\}\)/);
  const layer = elementsOf(panel('components/conversations/ConversationsDrawer.vue')).find((el) =>
    classes(el).includes('conversations-layer'),
  );
  assert.ok(layer && directive(layer, 'if'), 'the drawer is mounted only while open');
  assert.match(css, /\.drawer-enter-from \.conversations[^{]*\{[^}]*translateX\(-/);
  assert.match(css, /prefers-reduced-motion: reduce\)\s*\{[^}]*transition: none/);
});

test('one xterm instance, outside Vue reactivity, in a host Vue never patches', () => {
  const created = nodes(sourceNames).filter(
    ({ node }) => node.type === 'NewExpression' && isIdentifier(node.callee, 'TerminalView'),
  );
  assert.deepEqual(
    created.map(({ name }) => name),
    [TERMINAL_SLOT],
    'one TerminalView, created by the terminal slot',
  );
  assert.ok(
    nodes([TERMINAL_SLOT]).some(({ node }) => isCallNode(node) && calleeName(node) === 'markRaw'),
    'the slot is markRaw',
  );
  for (const { name, node } of nodes(uiNames.filter((n) => n !== TERMINAL_SLOT))) {
    const callee = isCallNode(node) ? member(node.callee) : null;
    if (callee && memberName(callee) === 'dispose')
      assert.notEqual(memberName(callee.object), 'term', name + ' disposes xterm');
  }
  for (const { name, node } of nodes(uiNames))
    if (isCallNode(node) && ['reactive', 'ref', 'shallowRef'].includes(calleeName(node) ?? ''))
      for (const arg of node.arguments)
        assert.ok(
          !(
            arg.type === 'NewExpression' &&
            arg.callee.type === 'Identifier' &&
            /Terminal/.test(arg.callee.name)
          ),
          name + ' makes a terminal reactive',
        );
  const host = byId(panel('components/terminal/TerminalPane.vue'), 'terminal');
  assert.equal(host.children.length, 0, '#terminal has no template children');
  assert.deepEqual(
    host.props.map((p) => p.name).sort(),
    ['class', 'id', 'ref'],
    '#terminal has no bindings',
  );
  const pane = byTag(panel('App.vue'), 'TerminalPane');
  for (const d of directives(pane))
    assert.ok(
      !['if', 'else', 'else-if', 'show', 'for'].includes(d.name),
      'TerminalPane v-' + d.name,
    );
  assert.ok(!has(pane, 'key'), 'TerminalPane is never re-keyed');
  for (const { name, value } of strings(uiNames.filter((n) => !n.endsWith('TerminalPane.vue'))))
    assert.notEqual(value, '#terminal', name + ' reaches into #terminal');
});

test('attachment chips are passive boxes beside #terminal; the notice is themed and passes clicks through', () => {
  const chips = byId(panel('components/terminal/AttachmentChips.vue'), 'attachment-chips');
  assert.equal(attr(chips, 'aria-hidden'), 'true', 'chips add no duplicate text for readers');
  const [chip] = childElements(chips);
  assert.ok(chip, 'one chip per known reference');
  assert.equal(chip.children.length, 0, 'a chip is an empty box; the native text shows through');
  for (const el of [chips, chip])
    assert.deepEqual(
      directives(el).filter((d) => d.name === 'html' || d.name === 'on'),
      [],
      'chips render no markup and take no events',
    );
  const view = byId(panel('components/terminal/TerminalPane.vue'), 'terminal-view');
  const beside = childElements(view).map(label);
  assert.ok(
    beside.includes('terminal') && beside.includes('AttachmentChips'),
    'chips are a sibling of #terminal inside the terminal view',
  );
  assert.match(rule('.attachment-chips'), /pointer-events:\s*none/, 'chips never take input');
  assert.doesNotMatch(rule('.attachment-chip'), /pointer-events:\s*auto/);
  assert.match(rule('.flash'), /pointer-events:\s*none/, 'the notice passes clicks through');
  assert.match(rule('.flash-close'), /pointer-events:\s*auto/, 'except its close button');
  const passive = rule('.term-status.is-passive');
  assert.match(passive, /position:\s*absolute/, 'a reconnect status never shifts the terminal');
  assert.match(passive, /pointer-events:\s*none/, 'nor takes the pointer from it');
  for (const property of ['background', 'color', 'border'])
    assert.match(
      rule('.flash'),
      new RegExp(`${property}:[^;]*var\\(--`),
      'theme token ' + property,
    );
});

// ── pixel icons ──
const iconFiles = new Map<string, string | undefined>();
for (const node of program(ICONS).program.body) {
  if (node.type !== 'ImportDeclaration') continue;
  const local = node.specifiers[0]?.local.name;
  assert.ok(local, 'icon imports bind a name');
  iconFiles.set(local, /^pixelarticons\/svg\/(.+)\.svg\?inline$/.exec(node.source.value)?.[1]);
}
const iconNames = new Set<string>();
for (const node of nodesOf(ICONS)) {
  const init = declares(node, 'ICONS');
  if (!init) continue;
  // Frozen, and every entry is one of the imported SVGs.
  assert.ok(isCall(init, 'Object', 'freeze'), 'ICONS is frozen');
  const [table] = init.arguments;
  assert.ok(table?.type === 'ObjectExpression', 'ICONS is a static table');
  for (const property of table.properties) {
    const name = keyName(property);
    assert.ok(property.type === 'ObjectProperty' && name, 'ICONS has only plain entries');
    assert.ok(
      property.value.type === 'Identifier' && iconFiles.has(property.value.name),
      name + ' is an imported pixelarticons SVG',
    );
    iconNames.add(name);
  }
}

test('every icon is a local free pixelarticons SVG from one static allowlist', async () => {
  assert.ok(iconNames.size >= 20);
  for (const [local, file] of iconFiles) {
    assert.ok(file, local + ' comes from pixelarticons/svg');
    const svg = await read(`node_modules/pixelarticons/svg/${file}.svg`);
    assert.match(svg, /^<svg[^>]*viewBox="0 0 24 24"/, file + ' is a 24×24 pixelarticons SVG');
    assert.doesNotMatch(svg, /<script|href=|url\(/i, file + ' is plain shapes');
  }
  assert.equal((await json('node_modules/pixelarticons/package.json')).version, '2.4.2');
  assert.match(await read('node_modules/pixelarticons/LICENSE'), /^MIT License/);
  // Only icons.ts imports SVGs, and nothing renders SVG markup.
  for (const { name, node } of nodes(sourceNames))
    if (node.type === 'ImportDeclaration' && /\.svg/.test(node.source.value))
      assert.equal(name, ICONS, name + ' imports an SVG');
  const ICON = panel('components/controls/PixelIcon.vue');
  for (const { name, el } of templateElements(components))
    assert.notEqual(el.tag, 'svg', name + ' renders SVG markup');
  const [icon] = elementsOf(ICON);
  assert.equal(attr(icon, 'aria-hidden'), 'true', 'icons are decorative');
  assert.equal(icon.children.length, 0, 'drawn as a CSS mask, no markup inside');
  assert.ok(
    nodes([ICON]).some(({ node }) => isCallNode(node) && calleeName(node) === 'iconUrl'),
    'only allowlisted names resolve',
  );
});

test('every icon name the UI uses exists; buttons keep their accessible names', () => {
  const used: [string, string][] = [];
  for (const { name, el } of templateElements(components)) {
    if (el.tag !== 'PixelIcon' && el.tag !== 'CheckLine') continue;
    const prop = el.tag === 'PixelIcon' ? 'name' : 'icon';
    const fixed = attr(el, prop),
      dynamic = bound(el, prop);
    assert.ok(fixed || dynamic, `${name}: <${el.tag}> needs a ${prop}`);
    const names = fixed
      ? [fixed]
      : literals(parseExpression(dynamic ?? '', { plugins: ['typescript'] }));
    for (const icon of names) used.push([name, icon]);
  }
  for (const { name, node } of nodes(uiNames)) {
    for (const icon of stringProps(node, 'icon')) used.push([name, icon]);
    // The selection dialog maps each capture kind to its icon.
    const table = declares(node, 'KIND_ICONS');
    if (table?.type !== 'ObjectExpression') continue;
    for (const property of table.properties)
      if (property.type === 'ObjectProperty')
        for (const icon of literals(property.value)) used.push([name, icon]);
  }
  assert.ok(used.length >= 40, 'icons are used across the UI');
  for (const [name, icon] of used) assert.ok(iconNames.has(icon), `${name}: unknown icon ${icon}`);
  for (const required of [
    'settings',
    'close',
    'conversations',
    'down',
    'pick',
    'grid',
    'shot',
    'region',
    'frames',
    'add',
    'stop',
    'unlink',
  ])
    assert.ok(
      used.some(([, icon]) => icon === required),
      'uses ' + required,
    );
});

test('no Unicode or CSS-drawn control glyphs remain in Piko’s own interface', () => {
  // Typography (·, …, —), keyboard hints (↑↓, ⌥) and prose arrows (Settings → General) stay text.
  const GLYPHS = /[⚙✕✓✗⟲↻↺⤓↗←▾▸▴◂❯❮●○◌◐◑■□▢⌖▦◫⬚☰⋯✎⏹⏏]/u;
  for (const { name, value } of strings(uiNames))
    assert.doesNotMatch(value, GLYPHS, name + ': ' + value);
  assert.doesNotMatch(css, /content:\s*['"][^'"]+['"]/, 'no glyphs drawn by CSS pseudo-elements');
  assert.doesNotMatch(css, /\.stop-square\s*\{[^}]*background:/, 'Stop is the pixel stop icon');
});

test('the UI never types Enter, Escape or Ctrl+C itself; the server sends the native Escape', () => {
  for (const { name, value } of strings(uiNames)) assert.doesNotMatch(value, /[\r\x1b\x03]/, name);
  const interrupt = nodes(uiNames).filter(({ node }) => isCall(node, 'api', 'interrupt'));
  assert.equal(interrupt.length, 1, 'Stop has one request path');
});

test('footer has only browser tools, files, Bug and Stop; no Piko timer, chat composer, wrapper menu or native resume picker', () => {
  const TOOLBAR = panel('components/terminal/BrowserToolbar.vue');
  const BUG = panel('components/terminal/BugCapture.vue');
  const STOP = panel('components/terminal/StopButton.vue');
  const all = templateElements(components).map(({ el }) => el);
  assert.equal(all.filter((e) => e.tag === 'textarea').length, 0, 'no second composer');
  const tools = nodesOf(TOOLBAR).flatMap((node) => declares(node, 'TOOLS') ?? []);
  assert.equal(tools.length, 1);
  const tool = (key: string) =>
    tools.flatMap((list) =>
      list.type === 'ArrayExpression'
        ? list.elements.flatMap((item) => (item ? stringProps(item, key) : []))
        : [],
    );
  assert.deepEqual(tool('action'), ['pick', 'grid', 'shot', 'region', 'frames']);
  for (const key of ['icon', 'label', 'tip'])
    assert.equal(tool(key).length, 5, 'every tool has a ' + key);
  const bar = byId(TOOLBAR, 'toolbar');
  assert.deepEqual(childElements(bar).map(label), [
    'tool',
    'file-button',
    'BugCapture',
    'tool-spacer',
    'run-state',
    'tool-tip',
  ]);
  const [each] = childElements(bar);
  assert.ok(directive(each, 'for'), 'one button per tool');
  assert.match(listener(each, 'click') ?? '', /session\.cancelPicker\(\).*session\.browserAction\(/);
  assert.equal(listener(byId(TOOLBAR, 'file-button'), 'click'), 'session.pickFiles()');

  // One tooltip for the whole toolbar: each control describes itself and has no native title,
  // so a disabled control still explains why and only one bubble ever shows.
  const controls = [TOOLBAR, BUG, STOP].flatMap((name) =>
    elementsOf(name).filter((el) => has(el, 'data-tip-title')),
  );
  assert.equal(controls.length, 4, 'tools, files, Bug and Stop');
  for (const control of controls) {
    assert.equal(control.tag, 'button');
    assert.equal(attr(control, 'type'), 'button', label(control) + ' never submits');
    for (const name of ['data-tip-text', 'data-tip-note', 'aria-label', 'aria-describedby'])
      assert.ok(has(control, name), `${label(control)} has ${name}`);
    assert.ok(!has(control, 'title'), label(control) + ' has no second, native tooltip');
  }
  assert.equal(attr(byTag(TOOLBAR, 'div'), 'role'), 'tooltip');

  // A capture is reviewed first; attaching or discarding it is always an explicit click.
  const review = elementsOf(BUG).find((el) => classes(el).includes('bug-actions'));
  assert.ok(review, 'the bug card has its actions');
  assert.deepEqual(
    childElements(review).map((el) => listener(el, 'click')),
    ['reset', 'attach'],
  );

  assert.ok(!sources.has(panel('components/terminal/ElapsedTime.vue')), 'no Piko elapsed timer');
  assert.ok(!sources.has(panel('composables/useNow.ts')), 'no Piko clock');
  assert.equal(all.filter((e) => attr(e, 'role') === 'timer').length, 0, 'no timer role');
  assert.doesNotMatch(css, /\.elapsed\b/, 'no elapsed styles left');
  const stop = byId(STOP, 'stop-button');
  const runState = childElements(bar).find((el) => classes(el).includes('run-state'));
  assert.deepEqual(runState && childElements(runState).map(label), ['StopButton']);
  assert.match(bound(stop, 'aria-label') ?? '', /STOP_LABEL : 'Stop unavailable: '/);
  assert.equal(bound(stop, 'disabled'), '!stop.enabled');
  assert.equal(listener(stop, 'click'), 'session.requestStop()');
  for (const element of all) {
    const names = [attr(element, 'id'), ...classes(element)];
    for (const gone of [
      'elapsed',
      'elapsed-time',
      'cli-menu',
      'cli-button',
      'interrupt-button',
      'selections',
      'selection-insert',
      'attachments',
      'attachment-row',
      'attachment-bar',
      'composer',
      'chip',
    ])
      assert.ok(!names.includes(gone), 'no timer, wrapper menu, chip row or insert step: ' + gone);
  }
  for (const { name, node } of nodes(sourceNames)) {
    assert.ok(!isCall(node, 'api', 'command'), name + ' uses a native slash-command wrapper');
    assert.ok(
      !(
        node.type === 'ObjectProperty' &&
        keyName(node) === 'resume' &&
        node.value.type === 'BooleanLiteral' &&
        node.value.value
      ),
      name + ' asks for a generic resume picker',
    );
  }
  assert.ok(nodes(uiNames).some(({ node }) => isCall(node, 'api', 'resumeSession')));
});

test('the API facade has no command wrapper, and the smoke mock invents no method', () => {
  const real = apiKeys(program(API));
  assert.ok(!real.includes('command'), 'no frontend command facade');
  const mocked = apiKeys(mock);
  assert.deepEqual(
    mocked.filter((key) => !real.includes(key)),
    [],
    'the mock has only real methods',
  );
  // Pinned, so a new facade method must either be mocked or listed here on purpose.
  assert.deepEqual(
    real.filter((key) => !mocked.includes(key)),
    [
      'cancelSelection',
      'deleteSkill',
      'prepareLegacy',
      'reconnectSession',
      'releaseLegacy',
      'saveBug',
      'saveSkill',
    ],
    'facade methods the smoke mock does not model yet',
  );
  for (const { name, node } of nodes(uiNames)) {
    const m = member(node);
    if (!m || m.computed || !isIdentifier(m.object, 'api')) continue;
    const method = memberName(m);
    assert.ok(method && real.includes(method), `${name} calls api.${method}`);
  }
});

test('Vue is pinned, build-time only, and the shipped bundles are runtime-only', async () => {
  const pkg = await json('package.json');
  const dev = record(pkg.devDependencies, 'devDependencies');
  const runtime = record(pkg.dependencies, 'dependencies');
  for (const name of [
    'vue',
    '@vue/compiler-sfc',
    '@vue/compiler-dom',
    'vite',
    '@vitejs/plugin-vue',
  ])
    assert.match(String(dev[name] ?? ''), /^\d+\.\d+\.\d+$/, name + ' pinned');
  assert.equal(dev.vue, dev['@vue/compiler-sfc']);
  assert.equal(dev.vue, dev['@vue/compiler-dom']);
  for (const name of ['vue', 'vite', '@xterm/xterm', '@xterm/addon-fit'])
    assert.equal(runtime[name], undefined, name + ' is not a runtime dependency');
  const bundles = await files('build/extension/assets/', /\.js$/);
  assert.ok(bundles.length >= 1, 'npm test builds the frontend first');
  // Namespace and schema identifiers, and Vue's error reference: named in strings, never fetched.
  const identifiers =
    /^https?:\/\/(www\.w3\.org\/|vuejs\.org\/error-reference\/|json-schema\.org\/draft)/;
  for (const name of bundles) {
    const code = await read(name);
    assert.doesNotMatch(code, /new Function\(|\beval\(/, name + ' needs unsafe-eval');
    assert.doesNotMatch(
      code,
      /compileToFunction|Vue\.compile/,
      name + ' ships the template compiler',
    );
    assert.doesNotMatch(code, /<script/, name);
    for (const [url] of code.matchAll(/https?:\/\/[^\s"'`\\)]+/g))
      // Zod parses bracketed IPv6 candidates with URL; the template is not a network destination.
      if (!/^http:\/\/\[\$\{[\w$]+\}\]$/.test(url))
        assert.match(url, identifiers, `${name} references ${url}`);
  }
  const built = await read('build/extension/panel.html');
  assert.match(
    built,
    /<script type="module" crossorigin src="\.\/assets\/panel-[\w-]+\.js"><\/script>/,
  );
  for (const [, , url] of built.matchAll(/\b(src|href)="([^"]*)"/g))
    assert.match(url, /^\.\/assets\/[\w.-]+$/, 'panel.html loads only its own assets');
  assert.doesNotMatch(built, /panel\.js"|main\.ts|\.vue/);
  assert.deepEqual(
    await json('build/extension/manifest.json'),
    await json('extension/manifest.json'),
  );
});
