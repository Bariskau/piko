import { readdir } from 'node:fs/promises';
import { invocation, localAppData, locateCommand, searchPath, windows } from './platform.ts';
import { delimiter, dirname, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pikoInstructions } from './skills.ts';

const execute = promisify(execFile);
export function cliEnvironment(): NodeJS.ProcessEnv & { PATH: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    FORCE_COLOR: '3',
    NODE_TLS_REJECT_UNAUTHORIZED: '1',
  };
  for (const key of Object.keys(env)) {
    if (
      (key.startsWith('CODEX_') && key !== 'CODEX_HOME') ||
      key.startsWith('PIKO_') ||
      ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'NO_COLOR'].includes(key)
    )
      delete env[key];
  }
  const inherited = searchPath(env);
  if (windows) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
  }
  const home = homedir();
  const prefix = env.npm_config_prefix || env.NPM_CONFIG_PREFIX;
  const fallback = windows
    ? [join(localAppData, 'pnpm'), join(localAppData, 'Volta/bin'), join(localAppData, 'Microsoft/WinGet/Links')]
    : [join(home, '.local/share/pnpm'), join(home, '.volta/bin'), join(home, '.npm-global/bin'),
       ...(process.platform === 'darwin' ? ['/opt/homebrew/bin'] : []), '/usr/local/bin', '/usr/bin', '/bin'];
  env.PATH = [
    ...new Set([
      dirname(process.execPath),
      join(home, '.local/bin'),
      ...(windows && env.APPDATA ? [join(env.APPDATA, 'npm')] : []),
      ...inherited.split(delimiter).filter(isAbsolute),
      ...(prefix && isAbsolute(prefix) ? [windows ? prefix : join(prefix, 'bin')] : []),
      ...(env.PNPM_HOME && isAbsolute(env.PNPM_HOME) ? [env.PNPM_HOME] : []),
      ...(env.VOLTA_HOME && isAbsolute(env.VOLTA_HOME) ? [join(env.VOLTA_HOME, 'bin')] : []),
      ...fallback,
      join(home, '.bun/bin'),
    ]),
  ].join(delimiter);
  return {...env, PATH: env.PATH};
}
export async function findCLI(name: string, override?: string) {
  if (override) {
    if (!isAbsolute(override) || /[\x00-\x1f]/.test(override))
      throw new Error('CLI path must be absolute.');
    const file = await locateCommand(override, '');
    if (!file) throw Error('CLI executable not found at the configured path.');
    return file;
  }
  const folders = cliEnvironment().PATH.split(delimiter);
  if (name === 'codex') {
    const installDir = process.env.CODEX_INSTALL_DIR;
    if (installDir && isAbsolute(installDir)) folders.push(installDir);
    if (windows) folders.push(join(localAppData, 'Programs/OpenAI/Codex/bin'));
  }
  try {
    const root = join(homedir(), '.nvm/versions/node');
    for (const version of (await readdir(root))
      .filter((v) => /^v\d+/.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })))
      folders.push(join(root, version, 'bin'));
  } catch {}
  const file = await locateCommand(name, folders.join(delimiter));
  if (file) return file;
  throw new Error(`${name} CLI not found. Install it and sign in in Terminal first.`);
}
export async function providers(settings: Record<string, string | undefined>) {
  return Promise.all(
    ['claude', 'codex'].map(async (id) => {
      try {
        const path = await findCLI(id, settings[id + 'Path']);
        const command = invocation(path, ['--version']);
        const { stdout } = await execute(command.file, command.args, {
          env: cliEnvironment(),
          timeout: 8000,
          maxBuffer: 16000,
        });
        return {
          id,
          name: id === 'claude' ? 'Claude Code' : 'Codex',
          path,
          version: stdout.trim(),
          available: true,
        };
      } catch (error) {
        return {
          id,
          name: id,
          path: settings[id + 'Path'] || '',
          version: '',
          available: false,
          error: error instanceof Error ? error.message : 'Provider unavailable.',
        };
      }
    }),
  );
}
// Older Codex builds start the TUI without this flag and reject it during argument parsing.
export async function supportsCodexNoDaemon(executable: string) {
  const command = invocation(executable, ['--help']);
  const result = await execute(command.file, command.args, {
    env: cliEnvironment(), timeout: 5000, maxBuffer: 256_000, windowsHide: true,
  }).catch(() => null);
  return !!result && /^\s*--no-daemon(?:\s|$)/m.test(result.stdout);
}
export function launchArguments(
  provider: string,
  { id, mcpPath, nativeSessionId = '', resume = false, projectPath, instructions = pikoInstructions(), codexNoDaemon = false }:
  {id:string; mcpPath:string; nativeSessionId?:string; resume?:boolean; projectPath:string; instructions?:string; codexNoDaemon?:boolean},
) {
  if (
    resume &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nativeSessionId || '')
  )
    throw new Error('Resume requires an exact saved native conversation ID.');
  // Add one invocation-scoped MCP without replacing native user/project/plugin config.
  const env = { PIKO_NEXT_SESSION: id };
  const server = { command: process.execPath, args: [mcpPath], env };
  if (provider === 'claude')
    return [
      ...(resume ? ['--resume', nativeSessionId] : ['--session-id', id]),
      '--mcp-config',
      JSON.stringify({ mcpServers: { piko_terminal: server } }),
      '--append-system-prompt',
      instructions,
    ];
  if (provider === 'codex')
    return [
      // Skills arrive through this scoped MCP's initialize.instructions. Do not
      // replace the user's developer_instructions, skill roots or plugin config.
      ...(codexNoDaemon ? ['--no-daemon'] : []),
      '--no-alt-screen',
      '--cd',
      projectPath,
      '-c',
      `mcp_servers.piko_terminal.command=${JSON.stringify(process.execPath)}`,
      '-c',
      `mcp_servers.piko_terminal.args=${JSON.stringify([mcpPath])}`,
      '-c',
      `mcp_servers.piko_terminal.env={PIKO_NEXT_SESSION=${JSON.stringify(id)}}`,
      '-c',
      'mcp_servers.piko_terminal.env_vars=["PIKO_NEXT_CONNECTION","PIKO_NEXT_TOKEN"]',
      ...(resume ? ['resume', nativeSessionId] : []),
    ];
  throw new Error('Unknown CLI provider.');
}
export const nativeCommands = {
  claude: {
    model: '/model',
    permissions: '/permissions',
    plan: '/plan',
    remote: '/remote-control',
    agents: '/agents',
    resume: '/resume',
  },
  codex: {
    model: '/model',
    permissions: '/permissions',
    plan: '/plan',
    agents: '/agent',
    resume: '/resume',
  },
};
