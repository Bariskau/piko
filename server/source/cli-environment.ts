import { win32, posix, dirname, isAbsolute } from 'node:path';

// Finder/Chrome do not source shell rc files. npm CLI launchers use
// /usr/bin/env node, so give them the companion's known Node runtime.
// Keep the user's PATH entries for their own tools/MCP servers.
export function cliEnvironment(
  executable: string | null,
  env = process.env,
  nodePath = process.execPath,
  platform = process.platform,
) {
  const separator = platform === 'win32' ? win32.delimiter : posix.delimiter;
  const inherited = env.PATH ?? env.Path ?? '';
  const clean = { ...env };
  if (platform === 'win32') delete clean.Path;
  return {
    ...clean,
    PATH: [
      ...new Set([
        dirname(nodePath),
        ...(executable && isAbsolute(executable) ? [dirname(executable)] : []),
        ...inherited.split(separator).filter(Boolean),
        // Finder-launched apps miss Homebrew. Keep custom PATH precedence while
        // making installed helpers such as gh available to both provider CLIs.
        ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
      ]),
    ].join(separator),
  };
}
