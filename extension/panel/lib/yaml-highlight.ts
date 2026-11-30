// Display-only YAML highlighting, one line at a time. Every line's tokens join back to exactly
// that line, so the viewer shows the original text byte for byte; tokens are plain text for Vue
// interpolation and are never parsed as HTML. It colours what a reader needs (keys, scalars,
// comments, block scalars) and does not validate YAML.
const NUMBER =
  /^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+|0x[\da-f]+|0o[0-7]+|\.inf|\.nan)$/i;
const CONSTANT = /^(?:true|false|null|~)$/i;
const BLOCK_INDICATOR = /^[|>][-+1-9]{0,2}$/;

// The index just past a quoted scalar starting at `start`, and whether it closed on this line.
function scanQuoted(text: string, start: number) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (quote === "'" && text[i] === "'" && text[i + 1] === "'") i++;
    else if (text[i] === quote) return { end: i + 1, closed: true };
  }
  return { end: text.length, closed: false };
}

function classify(word: string) {
  if (BLOCK_INDICATOR.test(word)) return 'indicator';
  if (NUMBER.test(word)) return 'number';
  if (CONSTANT.test(word)) return 'constant';
  return 'scalar';
}

type TokenKind =
  | 'block'
  | 'space'
  | 'comment'
  | 'scalar'
  | 'string'
  | 'tag'
  | 'punct'
  | 'key'
  | 'indicator'
  | 'number'
  | 'constant';
type Token = { type: TokenKind; text: string };
export function highlightYaml(content: string) {
  const lines = String(content).split('\n');
  let block: { indent: number } | null = null, // { indent } while inside a | or > block scalar
    quote: string | null = null; // '"' or "'" while a quoted scalar continues on the next lines
  return lines.map((line) => {
    const tokens: Token[] = [];
    const push = (type: TokenKind, text: string) => {
      if (text) tokens.push({ type, text });
    };
    if (block) {
      const indent = line.length - line.trimStart().length;
      if (!line.trim() || indent > block.indent) {
        push('block', line);
        return tokens;
      }
      block = null;
    }
    let rest = line;
    // After a quoted or plain value: spaces, then an optional comment.
    const tail = () => {
      const space = rest.slice(0, rest.length - rest.trimStart().length);
      push('space', space);
      rest = rest.slice(space.length);
      if (rest.startsWith('#')) push('comment', rest);
      else push('scalar', rest);
      rest = '';
    };
    const value = () => {
      const space = rest.slice(0, rest.length - rest.trimStart().length);
      push('space', space);
      rest = rest.slice(space.length);
      if (!rest) return;
      if (rest[0] === '#') {
        push('comment', rest);
        rest = '';
        return;
      }
      if (rest[0] === '"' || rest[0] === "'") {
        const { end, closed } = scanQuoted(rest, 0);
        push('string', rest.slice(0, end));
        if (!closed) quote = rest[0];
        rest = rest.slice(end);
        tail();
        return;
      }
      const at = rest.search(/\s#/),
        body = at < 0 ? rest : rest.slice(0, at);
      const words = body.trimEnd();
      const prefix = words.match(/^(?:[&*!][^\s]*\s*)+/)?.[0] || '';
      push('tag', prefix);
      const word = words.slice(prefix.length);
      const type = classify(word);
      push(type, word);
      push('space', body.slice(words.length));
      if (type === 'indicator') block = { indent: line.length - line.trimStart().length };
      rest = at < 0 ? '' : rest.slice(at);
      if (rest) tail();
    };

    if (quote) {
      const opened = quote;
      const { end, closed } = scanQuoted(opened + rest, 0);
      push('string', rest.slice(0, end - 1));
      rest = rest.slice(end - 1);
      if (closed) {
        quote = null;
        tail();
      }
      return tokens;
    }
    const indent = rest.slice(0, rest.length - rest.trimStart().length);
    push('space', indent);
    rest = rest.slice(indent.length);
    if (rest.startsWith('#')) {
      push('comment', rest);
      return tokens;
    }
    const marker = rest.match(/^(?:---|\.\.\.)(?=\s|$)/)?.[0];
    if (marker) {
      push('punct', marker);
      rest = rest.slice(marker.length);
      value();
      return tokens;
    }
    for (let dash; (dash = rest.match(/^-(\s+|$)/));) {
      push('punct', '-');
      push('space', dash[1]);
      rest = rest.slice(dash[0].length);
    }
    let key = '';
    if (rest[0] === '"' || rest[0] === "'") {
      const { end, closed } = scanQuoted(rest, 0);
      if (closed && /^\s*:(?=\s|$)/.test(rest.slice(end))) key = rest.slice(0, end);
    } else key = rest.match(/^[^\s#][^#]*?(?=\s*:(?:\s|$))/)?.[0] || '';
    if (key) {
      push('key', key);
      rest = rest.slice(key.length);
      const colon = rest.slice(0, rest.indexOf(':') + 1);
      push('punct', colon);
      rest = rest.slice(colon.length);
    }
    value();
    return tokens;
  });
}
