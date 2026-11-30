// Rasterize the original toolbar artwork for the Chrome extension using librsvg.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inflateSync, deflateSync, crc32 } from 'node:zlib';

const run = promisify(execFile),
  root = fileURLToPath(new URL('..', import.meta.url));
const assets = join(root, 'assets');
const dark = join(assets, 'piko-browser-icon.svg');
// Empty margin, in artwork pixels, kept around the face's drawn bounds.
const toolbarMargin = 2;

async function render(source: string, path: string, size: number) {
  await run('rsvg-convert', [
    '--width',
    String(size),
    '--height',
    String(size),
    '--keep-aspect-ratio',
    '--page-width',
    String(size),
    '--page-height',
    String(size),
    '--top',
    '0',
    '--output',
    path,
    source,
  ]);
}

// Same tile, rects, fills and pose as the dark artwork; only the face group's
// transform changes so the drawn bounds sit centred with a small margin.
function toolbarSvg(svg: string, margin = toolbarMargin) {
  const group = svg.slice(svg.indexOf('<g transform='));
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const m of group.matchAll(
    /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g,
  )) {
    const [x, y, w, h] = m.slice(1).map(Number);
    [left, top] = [Math.min(left, x), Math.min(top, y)];
    [right, bottom] = [Math.max(right, x + w), Math.max(bottom, y + h)];
  }
  const scale = 1024 / (Math.max(right - left, bottom - top) + 2 * margin),
    x = 512 - (scale * (left + right)) / 2,
    y = 512 - (scale * (top + bottom)) / 2;
  return svg.replace(
    /<g transform="[^"]*">/,
    `<g transform="translate(${+x.toFixed(4)} ${+y.toFixed(4)}) scale(${+scale.toFixed(4)})">`,
  );
}

// 8-bit RGBA PNG decode/encode, enough for rsvg-convert output and our own files.
function decodePng(data: Buffer) {
  const width = data.readUInt32BE(16),
    height = data.readUInt32BE(20),
    parts = [];
  for (let offset = 8; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    if (data.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      parts.push(data.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts)),
    stride = width * 4,
    pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x,
        a = x >= 4 ? pixels[i - 4] : 0,
        b = y ? pixels[i - stride] : 0,
        c = y && x >= 4 ? pixels[i - stride - 4] : 0,
        p = a + b - c,
        [da, db, dc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const predictor = [0, a, b, (a + b) >> 1, da <= db && da <= dc ? a : db <= dc ? b : c];
      pixels[i] = (raw[y * (stride + 1) + 1 + x] + predictor[filter]) & 255;
    }
  }
  return { width, pixels };
}

function encodePng(size: number, pixels: Buffer) {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length);
    out.write(type, 4, 'ascii');
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13),
    raw = Buffer.alloc((size * 4 + 1) * size);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  for (let y = 0; y < size; y++)
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Render at >=1024px, then area-average each block (alpha-weighted) down to the
// target size, so 1px features at 16px blend instead of vanishing under crispEdges.
async function renderToolbar(path: string, size: number) {
  const work = await mkdtemp(join(tmpdir(), 'piko-toolbar-')),
    factor = Math.ceil(1024 / size),
    big = size * factor;
  try {
    await writeFile(join(work, 'toolbar.svg'), toolbarSvg(await readFile(dark, 'utf8')));
    await render(join(work, 'toolbar.svg'), join(work, 'big.png'), big);
    const { width, pixels } = decodePng(await readFile(join(work, 'big.png')));
    if (width !== big) throw new Error(`unexpected ${width}px render`);
    const out = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const sum = [0, 0, 0, 0];
        for (let j = 0; j < factor; j++)
          for (let i = 0; i < factor; i++) {
            const o = ((y * factor + j) * big + x * factor + i) * 4,
              alpha = pixels[o + 3];
            for (let k = 0; k < 3; k++) sum[k] += pixels[o + k] * alpha;
            sum[3] += alpha;
          }
        const o = (y * size + x) * 4;
        if (sum[3]) for (let k = 0; k < 3; k++) out[o + k] = Math.round(sum[k] / sum[3]);
        out[o + 3] = Math.round(sum[3] / factor / factor);
      }
    await writeFile(path, encodePng(size, out));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

for (const size of [16, 32, 48, 128])
  await renderToolbar(join(root, 'extension/public', `piko-${size}.png`), size);
