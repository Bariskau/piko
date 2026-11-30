export const piko = {
  background: '#151719',
  foreground: '#e7e9e8',
  cursor: '#48dbaa',
  cursorAccent: '#151719',
  selectionBackground: '#315b4d',
  selectionForeground: '#ffffff',
  black: '#151719',
  red: '#f08a88',
  green: '#48dbaa',
  yellow: '#e2bd77',
  blue: '#71b7df',
  magenta: '#bd9cdd',
  cyan: '#7bd7c3',
  white: '#e7e9e8',
  brightBlack: '#949c9a',
  brightRed: '#ffaaa5',
  brightGreen: '#7ee5be',
  brightYellow: '#f2d293',
  brightBlue: '#94d1f0',
  brightMagenta: '#d3b5ef',
  brightCyan: '#a2e6d7',
  brightWhite: '#ffffff',
};
export const original = {
  background: '#282c34',
  foreground: '#d9dce0',
  cursor: '#ffffff',
  selectionBackground: '#4b5263',
};
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
export function mapRGB(r: number, g: number, b: number, background = false) {
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    chroma = max - min;
  if (chroma < 30 || max < 65) {
    if (background) return rgb(max < 35 ? piko.background : '#252a2e');
    return rgb(max < 35 ? piko.foreground : max < 180 ? '#a7afad' : piko.foreground);
  }
  let color;
  if (r > g * 1.25 && r > b * 1.15) color = piko.red;
  else if (r > b * 1.35 && g > b * 1.2) color = piko.yellow;
  else if (r > g * 1.15 && b > g * 1.1) color = piko.magenta;
  else color = piko.green;
  const values = rgb(color);
  return background
    ? values.map((v, i) => Math.round(v * 0.2 + rgb(piko.background)[i] * 0.8))
    : values;
}
function fromIndex(n: number): [number, number, number] {
  if (n >= 232) {
    const gray = 8 + (n - 232) * 10;
    return [gray, gray, gray];
  }
  const v = n - 16,
    steps = [0, 95, 135, 175, 215, 255];
  return [steps[Math.floor(v / 36)], steps[Math.floor(v / 6) % 6], steps[v % 6]];
}
// Only SGR styling changes. Cursor movement, text, links and terminal replies
// pass through untouched. Keep partial escape sequences across PTY chunks.
export class ColourStream {
  pending = '';
  convert(data: string) {
    const text = this.pending + data;
    this.pending = '';
    let out = '',
      offset = 0;
    while (offset < text.length) {
      const at = text.indexOf('\x1b[', offset);
      if (at < 0) {
        const end = text.endsWith('\x1b') ? text.length - 1 : text.length;
        out += text.slice(offset, end);
        this.pending = text.slice(end);
        break;
      }
      out += text.slice(offset, at);
      const rest = text.slice(at),
        match = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest);
      if (!match) {
        this.pending = rest;
        break;
      }
      const seq = match[0];
      if (seq.endsWith('m') && /^\x1b\[[\d;]*m$/.test(seq)) {
        const params = seq.slice(2, -1).split(';').map(Number),
          mapped = [];
        for (let i = 0; i < params.length; i++) {
          const code = params[i];
          if ((code === 38 || code === 48) && params[i + 1] === 2 && i + 4 < params.length) {
            mapped.push(
              code,
              2,
              ...mapRGB(params[i + 2], params[i + 3], params[i + 4], code === 48),
            );
            i += 4;
          } else if ((code === 38 || code === 48) && params[i + 1] === 5 && i + 2 < params.length) {
            const n = params[i + 2];
            if (n >= 16 && n <= 255) mapped.push(code, 2, ...mapRGB(...fromIndex(n), code === 48));
            else mapped.push(code, 5, n);
            i += 2;
          } else if (code === 7) {
            // Native reverse-video message bands become the common input surface.
            mapped.push(27, 38, 2, ...rgb(piko.foreground), 48, 2, 37, 42, 46);
          } else if (code === 27) {
            mapped.push(27, 39, 49);
          } else if (code === 30) {
            mapped.push(39);
          } else if (code === 47 || code === 107) {
            mapped.push(48, 2, 37, 42, 46);
          } else mapped.push(code);
        }
        out += '\x1b[' + mapped.join(';') + 'm';
      } else out += seq;
      offset = at + seq.length;
    }
    return out;
  }
}
