import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function sameToken(a: unknown, b: unknown) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}
export async function body(req: IncomingMessage, limit = 24 * 1024 * 1024): Promise<unknown> {
  let bytes = 0;
  const parts = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit)
      throw new Error('Request exceeds 24 MB. Use the native file picker for larger files.');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString() || '{}');
}
export function json(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}
