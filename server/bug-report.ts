import { z } from 'zod';

// Only these static route words may leave Chrome. Unrecognized segments (including IDs,
// user names, tenants and arbitrary slugs) are collapsed; origins and query strings never leave.
const words = [
  'api',
  'v1',
  'v2',
  'v3',
  'graphql',
  'auth',
  'login',
  'users',
  'projects',
  'settings',
  'search',
  'assets',
  'static',
  'src',
  'index.js',
  'app.js',
];
const segments = new Set(words);
export function routeShape(url: URL) {
  return (
    '/' +
    url.pathname
      .split('/')
      .filter(Boolean)
      .slice(0, 8)
      .map((s) => (segments.has(s) ? s : ':…'))
      .join('/')
  );
}
const path = z
  .string()
  .max(100)
  .refine(
    (s) =>
      s.startsWith('/') &&
      s
        .split('/')
        .slice(1)
        .every((v) => !v || v === ':…' || segments.has(v)),
  );
const ms = z.number().int().nonnegative().max(86400000);
export const verb = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER']);
export const bugEvent = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('request'),
    at: ms,
    duration: ms,
    method: verb,
    path,
    site: z.enum(['same-site', 'external']),
    status: z.number().int().min(0).max(599),
    failed: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('error'),
    at: ms,
    category: z.enum([
      'TypeError',
      'ReferenceError',
      'SyntaxError',
      'RangeError',
      'Error',
      'Console error',
    ]),
    line: z.number().int().nonnegative().optional(),
  }),
]);
export const bugReport = z.strictObject({
  events: z.array(bugEvent).max(100),
  duration: ms,
  omitted: z.number().int().nonnegative(),
  end: z.enum(['stopped', 'time limit', 'navigation', 'debugger disconnected']),
});
export type BugEvent = z.infer<typeof bugEvent>;
export type BugReport = z.infer<typeof bugReport>;
