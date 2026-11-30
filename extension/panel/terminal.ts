import { piko, ColourStream } from './colors.js';

import type { Terminal, IBuffer, ILinkProvider, ILink } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type {
  TerminalSize,
  TerminalConnection,
  TerminalConnectOptions,
  TerminalStatus,
  TerminalError,
  SelectionLink,
} from './types.ts';
type Cell = { x: number; y: number; width: number };
type FoundReference = { id: string; row: number; col: number; cells: number };
type Resolve = (link: SelectionLink) => string | null | undefined;
type Anchor = NonNullable<ReturnType<typeof readingAnchor>>;
type LinkOptions = {
  ready?: () => boolean;
  parsing?: () => boolean;
  defer?: (reply: () => void) => void;
};
export const TERMINAL_OPTIONS = {
  fontFamily: '"SFMono-Regular",Menlo,Monaco,monospace',
  fontSize: 13,
  lineHeight: 1.22,
  // overviewRuler.width sets xterm's scrollbar width (default 14px) and FitAddon's reserved
  // column space alike; its border uses the background colour (xterm rejects 'transparent').
  // The slider uses the colours of Piko's other 5px scrollbars.
  theme: {
    ...piko,
    overviewRulerBorder: piko.background,
    scrollbarSliderBackground: '#4a4e58',
    scrollbarSliderHoverBackground: '#6b707a',
    scrollbarSliderActiveBackground: '#6b707a',
  },
  cursorBlink: false,
  scrollback: 4000,
  allowProposedApi: true,
  overviewRuler: { width: 5 },
  // xterm's own wheel/trackpad multiplier (default 1), for the scrollback and for the wheel
  // reports a full-screen CLI receives alike; xterm keeps its fractional accumulation and
  // modifier handling.
  scrollSensitivity: 2,
};

// In mouse-reporting mode xterm sends exactly one wheel report per wheel event, however many lines
// the delta is worth, so scrollSensitivity cannot speed up a mouse wheel's coarse notches there.
// Such a notch has its native SGR report sent WHEEL_REPORTS times in total. "Coarse" is xterm's
// own trackpad heuristic inverted (pixel deltas of 50 or more, or line/page deltas); it cannot
// tell the hardware apart perfectly.
export const WHEEL_REPORTS = 2;
const WHEEL_TRACKING = new Set(['vt200', 'drag', 'any']);
const SGR_WHEEL = /^\x1b\[<(6[45]);\d+;\d+M$/;

// The wheel report button (64 up, 65 down) a coarse, trusted, vertical, unmodified wheel event
// would produce, or null.
export function coarseWheelButton(event: WheelEvent) {
  if (!event?.isTrusted || !Number.isFinite(event.deltaY) || event.deltaY === 0) return null;
  if (event.deltaX || event.deltaZ) return null;
  if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.deltaMode === 0 && Math.abs(event.deltaY) < 50) return null;
  return event.deltaY < 0 ? '64' : '65';
}

// Whether data is exactly one native SGR (or SGR-pixels) wheel report for that button.
export function isWheelReport(data: string, button: string) {
  return typeof data === 'string' && SGR_WHEEL.exec(data)?.[1] === button;
}

export function sizeChanged(
  previous: TerminalSize | null,
  next: TerminalSize | null,
): next is TerminalSize {
  if (
    !next ||
    !Number.isInteger(next.cols) ||
    !Number.isInteger(next.rows) ||
    next.cols < 1 ||
    next.rows < 1
  )
    return false;
  return !previous || previous.cols !== next.cols || previous.rows !== next.rows;
}

export function rafCoalescer(
  callback: () => void,
  schedule = globalThis.requestAnimationFrame?.bind(globalThis),
) {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    schedule(() => {
      pending = false;
      callback();
    });
  };
}

// Terminal replies (DA, cursor reports) produced while a snapshot is parsed
// belong to the old screen and must not reach the CLI as typed input.
export function createReplayGuard() {
  let replaying = false,
    generation = 0;
  return {
    get active() {
      return replaying;
    },
    start() {
      replaying = true;
      return ++generation;
    },
    end(token: number | null) {
      if (token === generation) replaying = false;
    },
    reset() {
      replaying = false;
      generation++;
    },
  };
}

// Only exact immutable selection references become links; other text and URLs stay native.
// Short references ([SS:1], [Element:2], …) count only when the current session knows them;
// legacy piko://selection/<uuid> references stay valid.
const SELECTION_LINK =
  /piko:\/\/selection\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9A-Za-z_-])/gi;
// Serials are positive safe integers, written without leading zeros.
const SHORT_REFERENCE = /\[(?:SS|Element|Region|Map|Bug):([1-9]\d*)\]/g;
const MAYBE_REFERENCE = /\[(?:SS|Element|Region|Map|Bug):\d|piko:\/\/selection\//i;
// Inspect at most one short token immediately before the live input cursor.
export function referenceEraseLength(buffer: IBuffer | undefined, resolve: Resolve) {
  if (!buffer?.getLine) return 1;
  let row = buffer.baseY + buffer.cursorY,
    col = buffer.cursorX,
    text = '';
  while (text.length < 32) {
    let line = buffer.getLine(row);
    if (col === 0) {
      if (!line?.isWrapped || row === 0) break;
      line = buffer.getLine(--row);
      col = line?.length ?? 0;
    }
    const char = line?.getCell(--col)?.getChars();
    if (!char || !/^[A-Za-z0-9:\[\] ]$/.test(char)) break;
    text = char + text;
    if (char === '[') break;
  }
  const match = /^(\[(?:Element|Region|SS|Map|Bug):[1-9]\d*\]) ?$/.exec(text);
  return match && resolve({ reference: match[1] }) ? text.length : 1;
}

export function selectionLinkRanges(text: string, positions: Cell[]) {
  const links = [];
  for (const match of text.matchAll(SELECTION_LINK)) {
    const start = match.index,
      end = match.index + match[0].length - 1;
    // Not part of a longer word or another URL (…/piko://… or host.piko://…).
    if (start > 0 && /[0-9A-Za-z_\-/.]/.test(text[start - 1])) continue;
    if (!positions[start] || !positions[end]) continue;
    links.push({
      id: match[1].toLowerCase(),
      text: match[0],
      start: positions[start],
      end: positions[end],
      from: start,
      to: end,
    });
  }
  for (const match of text.matchAll(SHORT_REFERENCE)) {
    if (!Number.isSafeInteger(Number(match[1]))) continue;
    const start = match.index,
      end = match.index + match[0].length - 1;
    if (!positions[start] || !positions[end]) continue;
    links.push({
      reference: match[0],
      text: match[0],
      start: positions[start],
      end: positions[end],
      from: start,
      to: end,
    });
  }
  return links.sort((a, b) => a.from - b.from);
}
// Joins soft-wrapped rows into one logical line and maps every string index to a
// 1-based buffer cell, so wide characters and wrapped references stay aligned.
export function logicalLine(buffer: Pick<IBuffer, 'getLine'>, y: number) {
  let first = y - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  let text = '';
  const positions = [];
  for (let row = first; ; row++) {
    const line = buffer.getLine(row);
    if (!line || (row > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      const width = Math.max(1, cell.getWidth());
      for (let i = 0; i < chars.length; i++) {
        text += chars[i];
        positions.push({ x: x + 1, y: row + 1, width });
      }
    }
  }
  return { text, positions };
}
// The selection a reference opens: short references only when known, legacy ones always
// (their details are looked up on click).
const linkTarget = (link: SelectionLink, resolve: Resolve) => resolve(link) || link.id || null;
// xterm caches each row's reply while the pointer stays on that row, so a short reference that
// is not known yet only because the session's selections are still loading gets its reply later
// (via `defer`, retried with force=true when the list arrives) instead of a cached "no link".
export function selectionLinkProvider(
  term: Pick<Terminal, 'buffer'>,
  onActivate: (id: string) => void,
  resolve: Resolve = () => null,
  { ready = () => true, parsing = () => false, defer = () => {} }: LinkOptions = {},
) {
  // Every fresh query supersedes the previous one (xterm keeps one reply per provider), so a
  // deferred answer whose row is no longer the latest query never reaches xterm.
  let latest = 0;
  function answer(
    y: number,
    callback: (links: ILink[] | undefined) => void,
    request: number,
    force: boolean,
  ) {
    if (request !== latest) return;
    const { text, positions } = logicalLine(term.buffer.active, y);
    const found = selectionLinkRanges(text, positions).filter(
      (link) => link.start.y <= y && link.end.y >= y,
    );
    // While a snapshot is being parsed every row waits: the buffer is not the real screen yet.
    const unresolved = !ready() && found.some((link) => link.reference && !resolve(link));
    if (!force && (parsing() || unresolved)) {
      defer(() => answer(y, callback, request, true));
      return;
    }
    const links = found
      .filter((link) => linkTarget(link, resolve))
      .map((link) => ({
        text: link.text,
        range: {
          start: { x: link.start.x, y: link.start.y },
          end: { x: link.end.x + link.end.width - 1, y: link.end.y },
        },
        decorations: { pointerCursor: true, underline: true },
        activate: (event: MouseEvent) => {
          event?.preventDefault?.();
          const id = linkTarget(link, resolve);
          if (id) onActivate(id);
        },
      }));
    callback(links.length ? links : undefined);
  }
  return {
    provideLinks(...[y, callback]: Parameters<ILinkProvider['provideLinks']>) {
      answer(y, callback, ++latest, false);
    },
  };
}

// Per buffer row, the cells a reference occupies (it may wrap across rows).
function rowSpans(positions: Cell[]) {
  const spans = new Map<number, { y: number; first: number; last: number }>();
  for (const p of positions) {
    const span = spans.get(p.y),
      last = p.x + p.width - 1;
    if (!span) spans.set(p.y, { y: p.y, first: p.x, last });
    else {
      span.first = Math.min(span.first, p.x);
      span.last = Math.max(span.last, last);
    }
  }
  return [...spans.values()];
}

// Known references visible in the active buffer (normal or alternate), as viewport cell spans.
// Reads only the public buffer API; the buffer itself is never written.
export function visibleReferences(buffer: IBuffer, rows: number, resolve: Resolve) {
  const top = buffer.viewportY || 0,
    found = [];
  for (let row = 0; row < rows; row++) {
    const line = buffer.getLine(top + row);
    // A wrapped row was already scanned with the logical line it continues.
    if (!line || (row > 0 && line.isWrapped)) continue;
    let first = top + row;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
    // Cheap plain-text check first; the cell walk runs only for lines that may hold a reference.
    if (typeof line.translateToString === 'function') {
      let joined = '';
      for (let y = first; ; y++) {
        const part = buffer.getLine(y);
        if (!part || (y > first && !part.isWrapped)) break;
        joined += part.translateToString(false);
      }
      if (!MAYBE_REFERENCE.test(joined)) continue;
    }
    const { text, positions } = logicalLine(buffer, first + 1);
    for (const link of selectionLinkRanges(text, positions)) {
      const id = resolve(link);
      if (!id) continue;
      for (const span of rowSpans(positions.slice(link.from, link.to + 1))) {
        const at = span.y - 1 - top;
        if (at < 0 || at >= rows) continue;
        found.push({ id, row: at, col: span.first - 1, cells: span.last - span.first + 1 });
      }
    }
  }
  return found;
}

// Pixel boxes for the passive chip overlay from the measured .xterm-screen cell geometry,
// relative to `origin` (the element the overlay is positioned in).
export function chipBoxes(
  found: FoundReference[],
  screen: Pick<DOMRect, 'width' | 'height' | 'left' | 'top'>,
  origin: Pick<DOMRect, 'left' | 'top'>,
  { cols, rows }: TerminalSize,
) {
  if (!found.length || !(cols > 0 && rows > 0) || !(screen.width > 0 && screen.height > 0))
    return [];
  const w = screen.width / cols,
    h = screen.height / rows,
    round = (n: number) => Math.round(n * 100) / 100;
  return found.map((c) => ({
    key: `${c.row}:${c.col}`,
    id: c.id,
    left: round(screen.left - origin.left + c.col * w),
    top: round(screen.top - origin.top + c.row * h),
    width: round(c.cells * w),
    height: round(h),
  }));
}

// FitAddon divides by xterm's fractional cell height, but rendered rows can be taller, so the
// last row may overflow the padded host. Returns the row count that really fits, measured.
export function fittingRows(rows: number, renderedHeight: number, availableHeight: number) {
  if (!(rows > 0 && renderedHeight > 0 && availableHeight > 0)) return rows;
  return Math.max(1, Math.min(rows, Math.floor((availableHeight + 0.5) / (renderedHeight / rows))));
}
// FitAddon measures the host's border box, so its columns run into the host's padding. Returns
// the column count whose rendered cells really fit `availableWidth`, measured; no sub-pixel
// tolerance, xterm's scrollbar starts right there. Never below FitAddon's minimum of 2.
export function fittingCols(cols: number, renderedWidth: number, availableWidth: number) {
  if (!(cols > 0 && renderedWidth > 0 && availableWidth > 0)) return cols;
  return Math.max(2, Math.min(cols, Math.floor((availableWidth + 0.01) / (renderedWidth / cols))));
}

// How many lines the viewport sits above the bottom of the normal buffer. The alternate screen
// has no scrollback, so it is always 0 there; nothing is ever invented.
export function scrollOffset(buffer: Pick<IBuffer, 'type' | 'baseY' | 'viewportY'> | undefined) {
  if (!buffer || buffer.type === 'alternate') return 0;
  const offset = Number(buffer.baseY) - Number(buffer.viewportY);
  return offset > 0 ? offset : 0;
}

// Whether the attached session's normal buffer has scrollback, so xterm's own proportional
// scrollbar stays shown. The alternate screen has none; retained history stays scrollable after
// the CLI stopped.
export function hasScrollback(
  buffer: Pick<IBuffer, 'type' | 'baseY'> | undefined,
  attached: boolean,
) {
  return !!attached && !!buffer && buffer.type !== 'alternate' && Number(buffer.baseY) > 0;
}

// A reading position is the logical line at the top of the viewport, found again by its text and
// a few neighbouring lines, never by a row count: output arriving while a session is away grows
// the bottom, the scrollback limit trims the top and another width re-wraps every row. Only the
// public buffer API is read, once when a session is left and once after its snapshot is parsed.
const ANCHOR_CONTEXT = 2,
  ANCHOR_TEXT = 256;

// The logical line starting at row y (soft-wrapped rows joined) and the row after it.
function logicalText(buffer: Pick<IBuffer, 'getLine'>, y: number) {
  let text = buffer.getLine(y)?.translateToString(false) ?? '',
    end = y + 1;
  for (let line; (line = buffer.getLine(end))?.isWrapped; end++)
    text += line.translateToString(false);
  return { text: text.trimEnd(), end };
}
// Bounded per line: a long line keeps a prefix and its length.
const fingerprint = (text: string) =>
  text.length > ANCHOR_TEXT ? `${text.slice(0, ANCHOR_TEXT)}\0${text.length}` : text;

// The anchor for a viewport scrolled above the bottom of the normal buffer, else null. `capacity`
// is the most rows the buffer holds (scrollback + rows); a full buffer has trimmed its top.
export function readingAnchor(buffer: IBuffer | undefined, capacity: number) {
  if (!buffer?.getLine || buffer.type === 'alternate') return null;
  const top = Number(buffer.viewportY),
    base = Number(buffer.baseY);
  if (!(top < base)) return null;
  let start = top;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  // Row flags only (no text) count the lines above it.
  let index = 0;
  for (let y = 1; y <= start; y++) if (!buffer.getLine(y)?.isWrapped) index++;
  const own = logicalText(buffer, start),
    before = [],
    after = [];
  for (let y = start; y > 0 && before.length < ANCHOR_CONTEXT;) {
    let first = y - 1;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
    before.push(fingerprint(logicalText(buffer, first).text));
    y = first;
  }
  // Lines below count only while they are scrollback: the screen under it may still be redrawn.
  for (let y = own.end; y < base && after.length < ANCHOR_CONTEXT;) {
    const next = logicalText(buffer, y);
    if (next.end > base) break;
    after.push(fingerprint(next.text));
    y = next.end;
  }
  let below = 0;
  for (let y = own.end; y < base; y++) if (!buffer.getLine(y)?.isWrapped) below++;
  // Characters above the top row inside a wrapped line, so another width finds the same row.
  let skip = 0;
  for (let y = start; y < top; y++) skip += buffer.getLine(y)?.translateToString(false).length ?? 0;
  return {
    text: fingerprint(own.text),
    before,
    after,
    index,
    below,
    skip,
    trimmed: buffer.length >= capacity,
  };
}

// The row to show at the top again, after a replay. Content only grows at the bottom and is
// trimmed at the top, so the line cannot move down: with nothing trimmed on either side it keeps
// its exact index, otherwise the lowest full match above that index (or anywhere, when the old
// top was already trimmed) wins. An anchor trimmed away gives the oldest retained row (0); content
// that is simply gone (a cleared screen) gives null, and the reader follows the bottom.
export function anchorRow(buffer: IBuffer, anchor: Anchor, capacity: number) {
  const starts = [],
    texts: string[] = [];
  for (let y = 0; y < buffer.length;) {
    const { text, end } = logicalText(buffer, y);
    starts.push(y);
    texts.push(fingerprint(text));
    y = end;
  }
  const trimmed = buffer.length >= capacity,
    lowest = !anchor.trimmed && !trimmed ? anchor.index : 0;
  let i = Math.min(texts.length - 1 - anchor.below, anchor.trimmed ? Infinity : anchor.index);
  for (; i >= lowest; i--) {
    if (texts[i] !== anchor.text) continue;
    // Context cut off by the top of the buffer does not match: a duplicate is never guessed.
    if (anchor.before.some((text, k) => texts[i - 1 - k] !== text)) continue;
    if (anchor.after.some((text, k) => texts[i + 1 + k] !== text)) continue;
    let row = starts[i];
    const end = starts[i + 1] ?? buffer.length;
    for (let skip = anchor.skip; row + 1 < end; row++) {
      const length = buffer.getLine(row)?.translateToString(false).length ?? 0;
      if (skip < length) break;
      skip -= length;
    }
    return row;
  }
  return trimmed ? 0 : null;
}

// Per-session reading anchors, bounded, oldest dropped first. Only sessions left while scrolled
// up are remembered; following the bottom is the default.
export const SCROLL_MEMORY = 24;
export function createScrollMemory(limit = SCROLL_MEMORY) {
  const anchors = new Map<string, Anchor>();
  return {
    save(id: string | null, anchor: Anchor | null) {
      if (!id) return;
      anchors.delete(id);
      if (!anchor) return;
      anchors.set(id, anchor);
      const oldest = anchors.keys().next();
      if (anchors.size > limit && !oldest.done) anchors.delete(oldest.value);
    },
    take(id: string) {
      const anchor = anchors.get(id) || null;
      anchors.delete(id);
      return anchor;
    },
    forget(id: string) {
      anchors.delete(id);
    },
    get size() {
      return anchors.size;
    },
  };
}

export interface ViewOptions {
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
  api: { connect(id: string, options: TerminalConnectOptions): TerminalConnection };
  onStatus?: (status: TerminalStatus) => void;
  onError?: (error: TerminalError) => void;
  onSelectionLink?: (id: string) => void;
  resolveReference?: Resolve;
  referencesReady?: () => boolean;
  onChips?: (chips: ReturnType<typeof chipBoxes>) => void;
  onScrollState?: (state: { behind: boolean }) => void;
  onScrollback?: (available: boolean) => void;
  scrollMemory?: ReturnType<typeof createScrollMemory>;
}
export class TerminalView {
  readonly term: Terminal;
  readonly fitAddon: FitAddon;
  readonly links: ReturnType<Terminal['registerLinkProvider']>;
  private screenInputVersion = 0;
  private parsedInputVersion = 0;
  readonly input: ReturnType<Terminal['onData']>;
  readonly guard: ReturnType<typeof createReplayGuard>;
  colour: ColourStream;
  disposed: boolean;
  readonly scheduleFit: () => void;
  readonly scheduleChips: () => void;
  chipEvents: Array<ReturnType<Terminal['onRender']>>;
  behind: boolean;
  scrollback: boolean;
  readonly observer: ResizeObserver;
  readonly host: HTMLElement;
  readonly api: ViewOptions['api'];
  readonly onStatus: NonNullable<ViewOptions['onStatus']>;
  readonly onError: NonNullable<ViewOptions['onError']>;
  readonly resolveReference: Resolve;
  readonly referencesReady: () => boolean;
  readonly onChips: NonNullable<ViewOptions['onChips']>;
  readonly onScrollState: NonNullable<ViewOptions['onScrollState']>;
  readonly onScrollback: NonNullable<ViewOptions['onScrollback']>;
  readonly scrollMemory: ReturnType<typeof createScrollMemory>;
  pendingLinks: (() => void) | null;
  connection: TerminalConnection | null;
  sessionId: string | null;
  status: TerminalStatus['status'] | 'idle';
  sent: TerminalSize | null;
  notch: { button: string; connection: TerminalConnection; sessionId: string | null } | null;
  chipKey: string | null;
  pendingScroll: { anchor: Anchor | null } | null;
  replayToken: number | null = null;
  constructor(
    host: HTMLElement,
    {
      Terminal,
      FitAddon,
      api,
      onStatus = () => {},
      onError = () => {},
      onSelectionLink = () => {},
      resolveReference = () => null,
      referencesReady = () => true,
      onChips = () => {},
      onScrollState = () => {},
      onScrollback = () => {},
      scrollMemory = createScrollMemory(),
    }: ViewOptions,
  ) {
    if (typeof Terminal !== 'function' || typeof FitAddon !== 'function')
      throw new Error('Terminal assets did not load. Restart Piko.');
    this.host = host;
    this.api = api;
    this.onStatus = onStatus;
    this.onError = onError;
    this.resolveReference = resolveReference;
    this.referencesReady = referencesReady;
    this.onChips = onChips;
    this.onScrollState = onScrollState;
    this.onScrollback = onScrollback;
    this.scrollMemory = scrollMemory;
    this.term = new Terminal(TERMINAL_OPTIONS);
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.open(host);
    this.links = this.term.registerLinkProvider(
      selectionLinkProvider(
        this.term,
        (id) => onSelectionLink(id),
        (link) => this.resolveReference(link),
        {
          ready: () => this.referencesReady(),
          parsing: () => this.guard.active,
          // Only the latest hovered row is waiting; an older row's request is superseded.
          defer: (answer) => {
            this.pendingLinks = answer;
          },
        },
      ),
    );
    this.pendingLinks = null;
    this.colour = new ColourStream();
    this.guard = createReplayGuard();
    this.connection = null;
    this.sessionId = null;
    this.status = 'idle';
    this.sent = null;
    // The coarse wheel event xterm is handling right now, until its own report (if any) is sent.
    this.notch = null;
    this.term.attachCustomWheelEventHandler?.((event) => {
      this.armNotch(event);
      return true;
    });
    this.input = this.term.onData((data) => {
      const notch = this.notch;
      this.notch = null;
      if (this.guard.active || !this.connection || this.status !== 'live') return;
      const repeat =
        notch?.connection === this.connection &&
        notch.sessionId === this.sessionId &&
        isWheelReport(data, notch.button);
      const erase =
        (data === '\x7f' || data === '\b') && this.parsedInputVersion === this.screenInputVersion
          ? referenceEraseLength(this.term.buffer?.active, this.resolveReference)
          : 1;
      this.screenInputVersion++;
      this.connection.input(data.repeat(repeat ? WHEEL_REPORTS : erase));
    });
    this.disposed = false;
    // A fit queued for the next frame may land after dispose; it then does nothing. The host may
    // also have moved without a resize, so chips are re-measured in the same frame.
    this.scheduleFit = rafCoalescer(() => {
      if (this.disposed) return;
      this.fit();
      this.layoutChips();
    });
    // Chips and the reading position follow every render, scroll, resize and buffer switch, at
    // most once per frame.
    this.chipKey = null;
    this.scheduleChips = rafCoalescer(() => {
      this.layoutChips();
      this.reportScroll();
      this.reportScrollback();
    });
    this.chipEvents = [
      this.term.onRender?.(this.scheduleChips),
      this.term.onScroll?.(this.scheduleChips),
      this.term.onResize?.(this.scheduleChips),
      this.term.buffer?.onBufferChange?.(this.scheduleChips),
    ];
    // Whether the reader is above the latest output (for "Jump to latest"). xterm itself keeps
    // following the bottom on new output and keeps a scrolled-up viewport where it is; Piko only
    // reads the position here and never scrolls on output.
    this.behind = false;
    this.scrollback = false;
    // { anchor } to restore once this session's snapshot is parsed (anchor null: follow the
    // bottom); null when nothing is pending.
    this.pendingScroll = null;
    this.observer = new ResizeObserver(() => this.scheduleFit());
    this.observer.observe(host);
  }
  // xterm calls this just before it handles the wheel event and, in mouse-reporting mode, emits
  // its single report through onData synchronously; the notch expires with the event.
  armNotch(event: WheelEvent) {
    this.notch = null;
    const button = coarseWheelButton(event);
    if (!button || this.disposed || this.guard.active || this.status !== 'live') return;
    if (!this.connection || !this.visible()) return;
    if (!WHEEL_TRACKING.has(this.term.modes?.mouseTrackingMode)) return;
    const notch = { button, connection: this.connection, sessionId: this.sessionId };
    this.notch = notch;
    queueMicrotask(() => {
      if (this.notch === notch) this.notch = null;
    });
  }
  // Called when the set of known selections changes.
  refreshReferences() {
    if (this.disposed) return;
    this.scheduleChips();
    if (this.referencesReady() && !this.guard.active) this.answerPendingLinks();
  }
  answerPendingLinks() {
    const answer = this.pendingLinks;
    this.pendingLinks = null;
    answer?.();
  }
  // Drops chips at once (no frame with another session's chips over new content).
  clearChips() {
    if (this.disposed || this.chipKey === '[]') return;
    this.chipKey = '[]';
    this.onChips([]);
  }
  layoutChips() {
    if (this.disposed) return;
    const screen = this.host.querySelector?.('.xterm-screen'),
      origin = this.host.parentElement;
    const boxes =
      screen && origin && this.visible() && this.term.buffer?.active
        ? chipBoxes(
            visibleReferences(this.term.buffer.active, this.term.rows, (link) =>
              this.resolveReference(link),
            ),
            screen.getBoundingClientRect(),
            origin.getBoundingClientRect(),
            this.size(),
          )
        : [];
    const key = JSON.stringify(boxes);
    if (key === this.chipKey) return;
    this.chipKey = key;
    this.onChips(boxes);
  }
  visible() {
    return this.host.clientWidth > 0 && this.host.clientHeight > 0;
  }
  fit() {
    // A hidden host measures 0x0; fitting then would shrink the PTY.
    if (!this.visible()) return this.size();
    const fitting = this.fittingSize();
    if (sizeChanged(this.size(), fitting)) this.term.resize(fitting.cols, fitting.rows);
    const next = this.size();
    if (this.connection && sizeChanged(this.sent, next)) {
      this.connection.resize(next.cols, next.rows);
      this.sent = next;
    }
    return next;
  }
  // FitAddon's proposal (public API), cut down to the cells that really fit the host's content box
  // minus xterm's scrollbar. Cell sizes come from the rendered .xterm-screen at the current grid,
  // so the terminal is resized once, straight to its final size.
  fittingSize() {
    const proposed = this.fitAddon.proposeDimensions?.();
    if (!proposed || !(proposed.cols > 0 && proposed.rows > 0)) return null;
    const screen = this.host.querySelector?.('.xterm-screen');
    if (!screen || typeof getComputedStyle !== 'function') return proposed;
    const style = getComputedStyle(this.host),
      px = (value: string) => parseFloat(value) || 0,
      // xterm draws its scrollbar inside the content box's right edge, reserved in every buffer.
      scrollbar =
        this.term.options?.scrollback === 0 ? 0 : (this.term.options?.overviewRuler?.width ?? 14),
      width = this.host.clientWidth - px(style.paddingLeft) - px(style.paddingRight),
      height = this.host.clientHeight - px(style.paddingTop) - px(style.paddingBottom),
      box = screen.getBoundingClientRect(),
      { cols, rows } = this.size();
    return {
      cols: fittingCols(proposed.cols, (box.width / cols) * proposed.cols, width - scrollbar),
      rows: fittingRows(proposed.rows, (box.height / rows) * proposed.rows, height),
    };
  }
  size() {
    return { cols: this.term.cols, rows: this.term.rows };
  }
  scrollOffset() {
    return scrollOffset(this.term.buffer?.active);
  }
  capacity() {
    return (this.term.options?.scrollback ?? TERMINAL_OPTIONS.scrollback) + this.term.rows;
  }
  readingAnchor() {
    return readingAnchor(this.term.buffer?.active, this.capacity());
  }
  reportScroll() {
    if (this.disposed) return;
    const behind = !!this.sessionId && !this.guard.active && this.scrollOffset() > 0;
    if (behind === this.behind) return;
    this.behind = behind;
    this.onScrollState({ behind });
  }
  // An explicit jump only: output never forces the reader down.
  scrollToBottom() {
    if (this.disposed) return;
    this.term.scrollToBottom?.();
    this.reportScroll();
  }
  reportScrollback() {
    if (this.disposed) return;
    const scrollback = hasScrollback(
      this.term.buffer?.active,
      !!this.sessionId && !!this.connection,
    );
    if (scrollback === this.scrollback) return;
    this.scrollback = scrollback;
    this.onScrollback(scrollback);
  }
  // A relaunched process starts a new screen: an older reading position no longer applies.
  forgetScroll(sessionId: string) {
    this.scrollMemory.forget(sessionId);
  }
  // After the snapshot is parsed, back to the line the reader was on, unless they already
  // scrolled during the replay.
  restoreScroll() {
    const anchor = this.pendingScroll?.anchor;
    this.pendingScroll = null;
    const buffer = this.term.buffer?.active;
    if (!anchor || !buffer?.getLine || buffer.type === 'alternate') return;
    if (Number(buffer.viewportY) !== Number(buffer.baseY)) return;
    const row = anchorRow(buffer, anchor, this.capacity());
    if (row !== null && row < buffer.baseY) this.term.scrollToLine?.(row);
  }
  attach(sessionId: string) {
    if (this.disposed || (this.sessionId === sessionId && this.connection)) return;
    this.detach();
    this.sessionId = sessionId;
    this.pendingScroll = { anchor: this.scrollMemory.take(sessionId) };
    const { cols, rows } = this.fit();
    this.sent = { cols, rows };
    this.connection = this.api.connect(sessionId, {
      cols,
      rows,
      onOutput: (data) => {
        if (this.sessionId !== sessionId) return;
        const version = this.screenInputVersion;
        this.term.write(this.colour.convert(data), () => {
          if (this.sessionId === sessionId) this.parsedInputVersion = version;
        });
      },
      onState: (state) => {
        if (this.sessionId === sessionId) this.state(state);
      },
      onError: (error) => {
        if (this.sessionId === sessionId) this.onError(error);
      },
    });
  }
  state(state: TerminalStatus) {
    this.notch = null;
    if (state.status === 'replaying') {
      // A reconnect replays the same session: keep the reader's place across it. Before the first
      // snapshot of an attach the screen is empty, so the remembered position stays pending.
      if (this.pendingScroll === null) this.pendingScroll = { anchor: this.readingAnchor() };
      const token = this.guard.start();
      this.resetScreen();
      this.replayToken = token;
    } else if (this.guard.active) {
      const token = this.replayToken,
        sessionId = this.sessionId;
      // The empty write resolves after the snapshot bytes have been parsed.
      this.term.write('', () => {
        this.guard.end(token);
        if (this.disposed) return;
        // A stale flush (another replay or session since) never moves the current screen.
        if (token === this.replayToken && sessionId === this.sessionId && !this.guard.active)
          this.restoreScroll();
        this.scheduleFit();
        this.refreshReferences();
      });
    }
    this.status = state.status;
    this.onStatus(state);
    this.reportScrollback();
  }
  detach() {
    if (this.disposed) return;
    // Before the snapshot is parsed the screen is not the session's yet: keep what was pending.
    this.scrollMemory.save(
      this.sessionId,
      this.pendingScroll ? this.pendingScroll.anchor : this.readingAnchor(),
    );
    this.pendingScroll = null;
    this.replayToken = null;
    this.notch = null;
    this.connection?.dispose();
    this.connection = null;
    this.sessionId = null;
    this.status = 'idle';
    this.sent = null;
    this.guard.reset();
    this.resetScreen();
    // Another session (or none) follows: a waiting row's answer belongs to the old one.
    this.pendingLinks = null;
    this.reportScroll();
    this.reportScrollback();
  }
  // A cleared screen drops chips at once. A waiting row keeps waiting: in a same-session replay
  // it is answered from the parsed snapshot, never from the empty buffer.
  resetScreen() {
    this.term.reset();
    this.colour = new ColourStream();
    this.clearChips();
  }
  focus() {
    if (!this.disposed) this.term.focus();
  }
  hasFocus() {
    return this.host.contains(document.activeElement);
  }
  // Only for a real unmount of the panel: the socket closes, the PTY keeps running on the server.
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.notch = null;
    this.observer.disconnect();
    this.connection?.dispose();
    this.connection = null;
    this.sessionId = null;
    this.links?.dispose?.();
    this.pendingLinks = null;
    this.input?.dispose?.();
    for (const event of this.chipEvents) event?.dispose?.();
    this.chipEvents = [];
    this.onChips([]);
    this.onScrollState({ behind: false });
    this.onScrollback(false);
    this.term.dispose();
  }
}
