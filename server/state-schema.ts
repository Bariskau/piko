import { z } from 'zod';

const provider = z.enum(['claude', 'codex']);
const project = z.looseObject({
  id: z.string(), name: z.string(), path: z.string(),
  kind: z.enum(['project','html']).default('project'),
  workspaceId: z.string().optional(), owner: z.string().optional(),
});
const session = z.looseObject({
  id: z.string(), provider, projectId: z.string(), title: z.string(),
  status: z.enum(['live','exited']), createdAt: z.string(),
  startedAt: z.string().optional(), updatedAt: z.string().optional(),
  exitCode: z.number().optional(), nativeSessionId: z.string().optional(),
  nativeHistoryPath: z.string().optional(), nativeInitialTitle: z.string().optional(),
  pikoSkillIds: z.array(z.string()).optional(), canResume: z.boolean().optional(),
  resumeUnavailableReason: z.string().optional(),
});
// Preserve unrecognized fields from older versions when the store is saved again.
export const stateSchema = z.looseObject({
  settings: z.looseObject({defaultProvider: provider, claudePath: z.string().optional(), codexPath: z.string().optional()}),
  projects: z.array(project), sessions: z.array(session),
});
export type StoredState = z.output<typeof stateSchema>;
export type StoredProject = z.output<typeof project>;
