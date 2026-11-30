import { z } from 'zod';
import { stateSchema } from '../../server/state-schema.ts';

const str = z.string(),
  flag = z.boolean(),
  integer = z.number().int(),
  maybe = str.optional();
export const project = stateSchema.shape.projects.element;
export const session = stateSchema.shape.sessions.element;
const browser = z.object({
  connected: flag,
  id: integer.optional(),
  title: maybe,
  url: maybe,
  boundOrigin: str.nullish(),
  pageVersion: integer.optional(),
});
export const bootstrap = stateSchema.extend({
  providers: z.array(
    z.object({
      id: z.enum(['codex', 'claude']),
      name: str,
      path: str,
      version: str,
      available: flag,
      error: maybe,
    }),
  ),
  browser,
});
export const context = z.object({
  ready: flag,
  state: z.enum(['unbound', 'other-tab', 'disconnected', 'unsupported', 'page-changed', 'ready']),
  canReconnect: z.boolean().optional(),
  pickerCancel: z.boolean().optional(),
  title: maybe,
  message: maybe,
});
export const selection = z.object({
  id: str,
  kind: z.enum(['pick', 'shot', 'grid', 'region', 'bug']),
  label: str,
  createdAt: str,
  reference: maybe,
  details: z.record(str, z.unknown()).optional(),
  image: z
    .union([
      str,
      z
        .object({ mimeType: str, data: str })
        .transform(({ mimeType, data }) => 'data:' + mimeType + ';base64,' + data),
    ])
    .nullish(),
});
export const capture = z.object({ selection: selection.optional(), message: maybe });
export const skills = z.array(
  z.object({
    id: str,
    name: str,
    instructions: str,
    enabled: flag,
    content: str,
    path: str,
    scope: str,
    source: maybe,
    projectFolder: maybe,
    requiresDependency: maybe,
  }),
);
export const message = z.object({ message: maybe });
export const ok = z.object({ ok: z.literal(true) });
export const interrupted = ok.extend({ interrupted: flag });
export const preview = z.object({ url: str, opened: flag.optional() });
export const drag = z.object({ dragToken: str });
const local = z.object({
  running: flag,
  script: maybe,
  manager: maybe,
  output: maybe,
  exitCode: integer.nullish(),
});
export const change = z.object({ status: maybe, message: maybe, local: local.optional() });
export const inspection = z.object({
  status: z.enum(['ready', 'installed', 'disabled']),
  bundler: maybe,
  config: str.nullish(),
  configChanged: flag.optional(),
  changes: z.array(str).optional(),
  legacy: flag.optional(),
  scripts: z.array(z.object({ name: str, command: str, hash: str })),
  docker: z.object({
    unavailable: maybe,
    containers: z.array(
      z.object({
        id: str,
        name: str,
        attached: flag,
        mount: z.object({ source: str, destination: str, projectDirectory: str }).optional(),
        compose: z
          .object({ service: str, project: str, directory: str, files: z.array(str) })
          .nullish(),
      }),
    ),
  }),
  local,
  terminal: str.nullish(),
  linking: z
    .object({
      state: z.enum(['browser-only', 'not-configured', 'unavailable', 'stopped', 'enabled', 'needs-repair']),
      message: maybe,
    })
    .optional(),
});
export const terminalMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output'), data: str }),
  z.object({ type: z.literal('error'), message: str, code: maybe }),
  z.object({
    type: z.literal('state'),
    status: z.enum(['live', 'exited', 'replaying']),
    canInterrupt: flag.optional(),
    activityId: integer.optional(),
    exitCode: integer.optional(),
    signal: integer.optional(),
  }),
]);
export const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('sessions') }),
  z.object({ type: z.literal('projects') }),
  z.object({ type: z.literal('browser'), browser }),
  z.object({ type: z.literal('selection'), sessionId: str, selection }),
]);
