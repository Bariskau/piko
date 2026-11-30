import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const root = new URL('../', import.meta.url),
  read = (name: string) => readFile(new URL(name, root));
function pngSize(data: Buffer) {
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(data.toString('ascii', 12, 16), 'IHDR');
  return [data.readUInt32BE(16), data.readUInt32BE(20)];
}

// iconutil re-encodes PNG metadata/compression. Compare decoded RGBA pixels,
// not file bytes. These generated fixtures are 8-bit, non-interlaced RGBA PNGs.
function pngPixels(data: Buffer) {
  const [width, height] = pngSize(data),
    parts = [];
  assert.equal(data[24], 8);
  assert.equal(data[25], 6);
  assert.equal(data[28], 0);
  for (let offset = 8; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    if (data.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      parts.push(data.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts)),
    stride = width * 4,
    pixels = Buffer.alloc(stride * height);
  assert.equal(raw.length, (stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    assert.ok(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x,
        left = x >= 4 ? pixels[i - 4] : 0,
        up = y ? pixels[i - stride] : 0,
        corner = y && x >= 4 ? pixels[i - stride - 4] : 0;
      const p = left + up - corner,
        dl = Math.abs(p - left),
        du = Math.abs(p - up),
        dc = Math.abs(p - corner);
      const predictor = [
        0,
        left,
        up,
        Math.floor((left + up) / 2),
        dl <= du && dl <= dc ? left : du <= dc ? up : corner,
      ][filter];
      pixels[i] = (raw[y * (stride + 1) + 1 + x] + predictor) & 255;
    }
  }
  return pixels;
}

const hex = (pixels: Buffer, i: number) => pixels.subarray(i, i + 3).toString('hex');
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

// The supplied originals. The toolbar icons are rasterized from these, never redrawn.
const originals = {
  'assets/piko-browser-icon.svg':
    '50615d06cfed2fee5524d8670762d0b7d87742e6f87354c7a0d9b772dcd1b1e7',
  'extension/public/piko-mascot.svg':
    '17d406ddfb42d9b10f6c7500ab7b91d288ba0321e2b1f75aba6cb900f1233046',
};

test('browser action and extension rasterize the original Piko tile at every required size', async () => {
  const manifest = JSON.parse((await read('extension/manifest.json')).toString());
  for (const [name, hash] of Object.entries(originals))
    assert.equal(sha256(await read(name)), hash, `${name} is the unchanged original`);
  // No separately drawn toolbar artwork may exist alongside the original.
  for (const name of ['assets/piko-toolbar-icon.svg', 'assets/piko-toolbar-icon-16.svg'])
    await assert.rejects(() => access(new URL(name, root)), { code: 'ENOENT' }, name);
  for (const size of [16, 32, 48, 128]) {
    const name = `piko-${size}.png`;
    assert.equal(manifest.icons[size], name);
    assert.equal(manifest.action.default_icon[size], name);
    assert.deepEqual(pngSize(await read('extension/public/' + name)), [size, size]);
  }

  // Every original face pixel lands, with its original fill, where the centred
  // placement puts it: the 36x34 drawing plus a 2px margin spans the 1024 tile.
  const svg = (await read('assets/piko-browser-icon.svg')).toString(),
    group = svg.slice(svg.indexOf('<g transform='));
  assert.match(svg, /<rect width="1024" height="1024" rx="246" ry="246" fill="#16191E"\/>/);
  const cells = new Map();
  for (const m of group.matchAll(
    /<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" fill="#([0-9A-F]{6})"/gi,
  )) {
    const [x, y, w, h] = m.slice(1, 5).map(Number);
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) cells.set(`${i},${j}`, m[5]);
  }
  assert.equal(cells.size, 890, 'all 288 original face rects parsed');
  const large = pngPixels(await read('extension/public/piko-128.png'));
  const unit = 128 / 40;
  for (const [cell, fill] of cells) {
    const [i, j] = cell.split(',').map(Number),
      x = Math.ceil(unit * (i + 2) + 0.01),
      y = Math.ceil(unit * (j + 3) + 0.01),
      o = (y * 128 + x) * 4;
    for (let k = 0; k < 3; k++)
      assert.ok(
        Math.abs(large[o + k] - parseInt(fill.slice(k * 2, k * 2 + 2), 16)) <= 24,
        `face cell ${cell} keeps #${fill} at ${x},${y}`,
      );
    assert.equal(large[o + 3], 255);
  }
  assert.deepEqual(
    [...large.subarray((2 * 128 + 64) * 4, (2 * 128 + 64) * 4 + 4)],
    [22, 25, 30, 255],
    'dark backing',
  );

  // Smaller sizes are area-averaged, not crispEdges/nearest: the face stays centred
  // and the opaque tile keeps blended edge pixels instead of dropping features.
  for (const size of [16, 32, 48]) {
    const pixels = pngPixels(await read(`extension/public/piko-${size}.png`));
    let left = size,
      top = size,
      right = -1,
      bottom = -1;
    const colours = new Set();
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const o = (y * size + x) * 4;
        colours.add(hex(pixels, o));
        if (pixels[o + 1] - pixels[o] <= 40) continue;
        [left, top, right, bottom] = [
          Math.min(left, x),
          Math.min(top, y),
          Math.max(right, x),
          Math.max(bottom, y),
        ];
      }
    assert.equal(pixels[3], 0, `${size}px rounded tile corner`);
    assert.equal(pixels[((size >> 1) * size + (size >> 1)) * 4 + 3], 255);
    assert.ok(right - left >= size * 0.8, `${size}px face fills the tile width`);
    assert.ok(Math.abs(left + right - (size - 1)) <= 2, `${size}px face centred horizontally`);
    assert.ok(Math.abs(top + bottom - (size - 1)) <= 2, `${size}px face centred vertically`);
    assert.ok(colours.size > 40, `${size}px is antialiased`);
  }
});

test('built extension ships the source icons, mascot and third-party notices', async () => {
  for (const size of [16, 32, 48, 128]) {
    const file = 'piko-' + size + '.png';
    assert.deepEqual(await read('build/extension/' + file), await read('extension/public/' + file));
  }
  assert.deepEqual(
    await read('build/extension/piko-mascot.svg'),
    await read('extension/public/piko-mascot.svg'),
  );
  const notice = await read('THIRD-PARTY-NOTICES.txt');
  assert.deepEqual(await read('build/extension/THIRD-PARTY-NOTICES.txt'), notice);
  assert.ok(
    notice
      .toString()
      .includes((await read('node_modules/pixelarticons/LICENSE')).toString().trim()),
  );
  const pkg = JSON.parse((await read('package.json')).toString()),
    lock = JSON.parse((await read('package-lock.json')).toString());
  assert.equal(pkg.version, JSON.parse((await read('extension/manifest.json')).toString()).version);
  assert.equal(pkg.version, lock.version);
  assert.equal(
    pkg.devDependencies.pixelarticons,
    lock.packages['node_modules/pixelarticons'].version,
  );
});
