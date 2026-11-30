// Read-only JSON tree rows. Only the rows a reader opened are built: each open container shows
// its children a page at a time and long strings show a preview until expanded. Values are
// returned as plain text for Vue text interpolation; nothing here is parsed as HTML or code.
export const PAGE = 100;
export const STRING_PREVIEW = 80;

type Key = string | number;
type Node = {
  id: string;
  path: Key[];
  depth: number;
  key: Key | null;
  parent: string | null;
  kind: ReturnType<typeof kindOf>;
  value: unknown;
  container: boolean;
  count: number;
  open: boolean;
  more: false;
};
type More = {
  id: string;
  depth: number;
  parent: string;
  kind: 'more';
  more: true;
  container: false;
  shown: number;
  count: number;
  next: number;
};
export type TreeRow = Node | More;
type Container = Record<string, unknown> | unknown[];
function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null;
}
function childAt(value: Container, key: Key): unknown {
  if (Array.isArray(value)) return value[Number(key)];
  return value[key];
}
export function kindOf(value: unknown) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return ['object', 'string', 'number', 'boolean'].includes(type) ? type : 'other';
}

export const nodeId = (path: Key[]) => JSON.stringify(path);
const sizeOf = (value: Container) =>
  Array.isArray(value) ? value.length : Object.keys(value).length;

// The containers open at first: the root and its small direct children.
export function initialExpanded(root: unknown, { small = 12 } = {}) {
  const open = new Set<string>();

  if (!isContainer(root)) return open;
  open.add(nodeId([]));
  const keys = Array.isArray(root)
    ? Array.from({ length: Math.min(root.length, PAGE) }, (_, i) => i)
    : Object.keys(root).slice(0, PAGE);
  for (const key of keys) {
    const child = childAt(root, key);
    if (isContainer(child) && sizeOf(child) <= small) open.add(nodeId([key]));
  }
  return open;
}

// Flat visible rows in document order. `pages` maps a container id to how many children show.
export function visibleRows(
  root: unknown,
  {
    expanded,
    pages = new Map(),
    page = PAGE,
  }: { expanded: ReadonlySet<string>; pages?: ReadonlyMap<string, number>; page?: number },
) {
  const rows: TreeRow[] = [];
  (function visit(
    value: unknown,
    path: Key[],
    depth: number,
    key: Key | null,
    parent: string | null,
  ) {
    const kind = kindOf(value),
      id = nodeId(path),
      container = isContainer(value),
      count = container ? sizeOf(value) : 0,
      open = container && expanded.has(id);
    rows.push({ id, path, depth, key, parent, kind, value, container, count, open, more: false });
    if (!open) return;
    const keys = kind === 'array' ? null : Object.keys(value);
    const shown = Math.min(count, pages.get(id) || page);
    for (let i = 0; i < shown; i++) {
      const childKey = keys ? keys[i] : i;
      visit(childAt(value, childKey), [...path, childKey], depth + 1, childKey, id);
    }
    if (shown < count)
      rows.push({
        id: id + '+more',
        depth: depth + 1,
        parent: id,
        kind: 'more',
        more: true,
        container: false,
        shown,
        count,
        next: Math.min(page, count - shown),
      });
  })(root, [], 0, null, null);
  return rows;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export function summary(row: Pick<TreeRow, 'kind' | 'count'>) {
  if (row.kind === 'array') return `[${plural(row.count, 'item')}]`;
  if (row.kind === 'object') return `{${plural(row.count, 'key')}}`;
  return '';
}

// A value's display text. Strings are shown escaped and quoted, so control characters and
// line breaks stay visible; a long one is cut only for display, with the hidden length given.
export function valueText(value: unknown, { full = false, limit = STRING_PREVIEW } = {}) {
  const kind = kindOf(value);
  if (kind === 'string') {
    const escaped = JSON.stringify(value).slice(1, -1);
    if (full || escaped.length <= limit) return { text: escaped, hidden: 0, kind };
    return { text: escaped.slice(0, limit), hidden: escaped.length - limit, kind };
  }
  if (kind === 'null') return { text: 'null', hidden: 0, kind };
  if (kind === 'number' || kind === 'boolean') return { text: String(value), hidden: 0, kind };
  return { text: String(value), hidden: 0, kind };
}

export function keyText(key: Key | null) {
  if (typeof key === 'number') return String(key);
  return key === '' ? '""' : key;
}
