import { invocation, locateCommand } from '../platform.ts';
import { realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { delimiter, resolve, join } from 'node:path';
import { prepareSourceLaunch, sourceEnvironment, sourceAdapterDirectory } from './source-launch.ts';
import { cliEnvironment } from './cli-environment.ts';
import { detectProject } from './project.ts';
import { defaultStorage } from '../storage-path.ts';

export const sourceUsage = `Usage: piko source run [--project <folder>] [--bundler <name>] [--config <file>] -- <command> [arguments...]

Examples:
  piko source run -- npm run dev
  piko source run -- pnpm run serve
  piko source run --project ./apps/web --bundler vite -- npm run dev

Runs any development command in the foreground. Vite, Webpack and Vue CLI can add source markers.
Other stacks keep their usual server and support browser inspection on the bound tab.
Does not edit project config, stop other servers, or install dependencies.
Use the project's normal command after --; shell syntax requires an explicit shell.
Direct Vite/Webpack CLIs and Vue CLI are supported. Custom programmatic servers
may need the manual plugin shown in Piko's Source Link guide. Check the app page
in Piko to verify source links; starting a process alone does not verify them.
`;

export function parseSourceRun(args: string[], cwd = process.cwd()) {
  if (args[0] !== 'source' || args[1] !== 'run') throw new Error(sourceUsage);
  const separator = args.indexOf('--', 2);
  if (separator < 0 || !args[separator + 1]) throw new Error(sourceUsage);
  const options: { project?: string; bundler?: string; config?: string } = {};
  for (let i = 2; i < separator; i += 2) {
    const flags = { '--project': 'project', '--bundler': 'bundler', '--config': 'config' } as const;
    const flag = args[i];
    const key = Object.hasOwn(flags, flag) ? flags[flag as keyof typeof flags] : undefined;
    if (
      !key ||
      options[key] !== undefined ||
      i + 1 >= separator ||
      !args[i + 1] ||
      args[i + 1].startsWith('--')
    )
      throw new Error('Invalid source run option.\n' + sourceUsage);
    options[key] = args[i + 1];
  }
  if (options.bundler && !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(options.bundler))
    throw new Error('Use a bundler name such as vite or webpack.');
  return {
    root: resolve(cwd, options.project || '.'),
    options: {
      ...(options.bundler ? { bundler: options.bundler } : {}),
      ...(options.config ? { config: options.config } : {}),
    },
    command: args.slice(separator + 1),
  };
}

export async function sourceRunPlan(
  args: string[],
  {
    cwd = process.cwd(),
    env = process.env,
    storage = env.PIKO_NEXT_STORAGE || defaultStorage,
  }: { cwd?: string; env?: NodeJS.ProcessEnv; storage?: string } = {},
) {
  const parsed = parseSourceRun(args, cwd);
  const root = await realpath(parsed.root);
  if (!(await stat(root)).isDirectory()) throw new Error('Source project must be a directory.');
  const [command, ...argv] = parsed.command;
  if ([command, ...argv].some((s) => s.includes('\0')))
    throw new Error('Command arguments cannot contain NUL.');
  const environment: NodeJS.ProcessEnv & { PATH: string } = cliEnvironment(null, env);
  environment.PATH = join(root, 'node_modules/.bin') + delimiter + environment.PATH;
  const executable = await locateCommand(command, environment.PATH, root);
  const { file: binary, args: parameters } = invocation(executable ?? '', argv);
  if (!binary)
    throw new Error(
      `Command not found: ${command}. Install your project's dependencies or check PATH.`,
    );
  const kind = parsed.options.bundler || (await detectProject(root)).bundler;
  if (environment.NODE_ENV !== 'production')
    environment.PIKO_SOURCE_ADAPTER = fileURLToPath(
      new URL('source-runtime.cjs', sourceAdapterDirectory),
    );
  else delete environment.PIKO_SOURCE_ADAPTER;
  if (!['vite', 'webpack', 'vue-cli'].includes(kind)) {
    if (parsed.options.config)
      throw Error('For this bundler, pass its config option to the command after --.');
    return { root, binary, args: [binary, ...parameters], env: environment, launch: null };
  }
  const launch = await prepareSourceLaunch(root, storage, parsed.options);
  // A nested invocation must never inherit another project's selected config.
  delete environment.PIKO_SOURCE_CONFIG;
  return {
    root,
    binary,
    args: [binary, ...parameters],
    env: sourceEnvironment(launch, environment),
    launch,
  };
}
