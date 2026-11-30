import { projectsRoutes } from './routes/projects.ts';
import { sessionsRoutes } from './routes/sessions.ts';
import { filesRoutes } from './routes/files.ts';
import { browserRoutes } from './routes/browser.ts';
import { sourceRoutes } from './routes/source.ts';
import { settingsRoutes } from './routes/settings.ts';
import { systemRoutes } from './routes/system.ts';
import type {ApiContext,Handler} from './contracts.ts';

// Authentication and origin checks happen once, before any route is dispatched.
export function createApiRoutes(context:ApiContext):Map<string,Handler> {
  return new Map(
    Object.entries({...projectsRoutes(context),...sessionsRoutes(context),...filesRoutes(context),
      ...browserRoutes(context),...sourceRoutes(context),...settingsRoutes(context),...systemRoutes(context)}),
  );
}
