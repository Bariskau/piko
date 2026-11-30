import { z } from 'zod';

export const sourceGuideSchema = z.object({
  cwd: z.string(),
  bundler: z.string(),
  framework: z.string(),
  commands: z.array(z.object({ name: z.string(), usual: z.string(), command: z.string() })),
  commandPrefix: z.string(),
  shortPrefix: z.string(),
  supported: z.boolean(),
  reason: z.nullable(z.string()),
  note: z.string(),
  manual: z.object({ vite: z.string(), webpack: z.string(), note: z.string() }),
});
export const sourceCheckSchema = z.object({
  state: z.enum(['connected', 'missing', 'unavailable']),
  message: z.string(),
  checkedAt: z.optional(z.string()),
});
export type SourceGuide = z.infer<typeof sourceGuideSchema>;
export type SourceCheck = z.infer<typeof sourceCheckSchema>;
