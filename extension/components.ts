// Runs explicitly in MAIN world. Only bounded serializable metadata is returned.
export function readComponent(elementRef: string) {
  // This function is serialized into the page by Chrome: keep its guards local.
  function record(value: unknown): value is Record<string, unknown> {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
  }
  function field(value: unknown, key: string): unknown {
    return record(value) ? value[key] : undefined;
  }
  function firstName(...values: unknown[]): string {
    return (
      values
        .find((value): value is string => typeof value === 'string' && value.length > 0)
        ?.slice(0, 100) || 'Anonymous'
    );
  }
  const el = document.querySelector(`[data-piko-ref="${CSS.escape(elementRef)}"]`);
  if (!el) return { unavailable: 'Element disappeared before component inspection' };
  const props = (value: unknown) =>
    Object.fromEntries(
      Object.entries(record(value) ? value : {})
        .filter(
          ([k, v]) =>
            !/(password|secret|token|auth|cookie|value|children|html)/i.test(k) &&
            ['string', 'number', 'boolean'].includes(typeof v),
        )
        .slice(0, 20)
        .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 120) : v]),
    );
  let node: Element | null = el,
    instance: unknown,
    fiber: unknown;
  while (node && !instance && !fiber) {
    instance = field(node, '__vueParentComponent') || field(node, '__vue__');
    const key = Object.keys(node).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
    );
    fiber = key ? field(node, key) : null;
    node = node.parentElement;
  }
  const owners: {
    name: string;
    props?: Record<string, unknown>;
    source: {
      file: string;
      line: number | null;
      column?: number;
      precision: string;
      projectId?: string;
      contentHash?: string;
    } | null;
  }[] = [];
  const markers = new Set<string>();
  function sourceMarker(value: unknown, precision: string) {
    if (typeof value !== 'string' || value.length > 4000) return;
    try {
      const m: unknown = JSON.parse(decodeURIComponent(value));
      if (
        !record(m) ||
        typeof m.project !== 'string' ||
        typeof m.hash !== 'string' ||
        typeof m.line !== 'number' ||
        typeof m.column !== 'number' ||
        m.v !== 1 ||
        typeof m.file !== 'string' ||
        m.file.length > 2000 ||
        !/^[a-f0-9]{20}$/.test(m.project) ||
        !/^[a-f0-9]{20}$/.test(m.hash) ||
        !Number.isInteger(m.line) ||
        !Number.isInteger(m.column) ||
        m.line < 1 ||
        m.column < 1
      )
        return;
      const key = `${m.project}:${m.file}:${m.line}:${m.column}`;
      if (markers.has(key)) return;
      markers.add(key);
      owners.push({
        name: String(m.tag || 'Source element').slice(0, 100),
        source: {
          file: m.file,
          line: m.line,
          column: m.column,
          projectId: m.project,
          contentHash: m.hash,
          precision,
        },
      });
    } catch {
      /* Page attributes are untrusted, optional metadata. */
    }
  }
  const marked = el.closest('[data-piko-source]');
  if (marked)
    sourceMarker(
      marked.getAttribute('data-piko-source'),
      marked === el ? 'source-element' : 'source-ancestor',
    );
  const inspector = el.closest('[data-v-inspector]')?.getAttribute('data-v-inspector');
  const match = inspector?.match(/^(.+):(\d+):(\d+)$/);
  if (match)
    owners.push({
      name: firstName(match[1].split('/').pop()),
      source: {
        file: match[1],
        line: Number(match[2]),
        column: Number(match[3]),
        precision: 'vue-inspector-location',
      },
    });
  let framework = 'unknown';
  if (instance) {
    framework = 'Vue';
    for (
      let depth = 0;
      record(instance) && depth < 20 && owners.length < 31;
      depth++, instance = field(instance, 'parent') || field(instance, '$parent')
    ) {
      const type = instance.type || instance.$options;
      const file = field(type, '__file'),
        line = field(type, '__frontman_templateLine');
      sourceMarker(
        field(field(instance.vnode, 'props'), 'data-piko-source') ||
          field(field(field(instance.$vnode, 'data'), 'attrs'), 'data-piko-source'),
        'vue-template-usage',
      );
      owners.push({
        name: firstName(field(type, 'name'), field(type, '__name'), field(type, '_componentTag')),
        props: props(instance.props || instance.$props),
        source:
          typeof file === 'string'
            ? {
                file,
                line: typeof line === 'number' ? line : null,
                precision: 'component-file',
              }
            : null,
      });
    }
  } else if (fiber) {
    framework = 'React';
    for (
      let depth = 0;
      record(fiber) && depth < 40 && owners.length < 8;
      depth++, fiber = field(fiber, 'return')
    ) {
      const type = fiber.type;
      if (!type || typeof type === 'string') continue;
      const src = fiber._debugSource;
      owners.push({
        name: firstName(
          field(type, 'displayName'),
          field(type, 'name'),
          field(field(type, 'render'), 'displayName'),
          field(field(type, 'render'), 'name'),
        ),
        props: props(fiber.memoizedProps),
        source:
          record(src) && typeof src.fileName === 'string'
            ? {
                file: src.fileName,
                line: typeof src.lineNumber === 'number' ? src.lineNumber : null,
                column: typeof src.columnNumber === 'number' ? src.columnNumber : undefined,
                precision: 'runtime-debug-hint',
              }
            : null,
      });
    }
  }
  return {
    framework,
    owners: owners.slice(0, 32),
    limitations: [
      'Runtime metadata may be absent in production.',
      'Source hints do not guarantee the exact template/JSX node line.',
      'Complex and sensitive-named props omitted.',
    ],
  };
}
