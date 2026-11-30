import { appData } from '../storage-path.ts';
import { access, readFile, realpath, readdir, writeFile, chmod, rename } from 'node:fs/promises';
import { invocation, locateCommand, windows, windowsDirectory } from '../platform.ts';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { posix, delimiter, sep, join, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { cliEnvironment } from './cli-environment.ts';
import { inspectSourceIntegration } from './source-integration.ts';
import { detectProject, developmentScripts, readProjectPackage } from './project.ts';
import { prepareSourceLaunch, sourceEnvironment, shellQuote } from './source-launch.ts';
import { parse, stringify } from 'yaml';
import {z} from 'zod';
const mountSchema=z.object({Type:z.string(),Source:z.string(),Destination:z.string()});
type Mount=z.output<typeof mountSchema>;
type Launch=Awaited<ReturnType<typeof prepareSourceLaunch>>;
type Compose={directory:string;project:string;service:string;files:string[]};
type Managed={child:ReturnType<typeof spawn>;running:boolean;manager:string;script:string;output:string;exitCode:number|null};
type Runner=(binary:string,args:string[],options:{env:NodeJS.ProcessEnv;timeout:number;maxBuffer:number})=>Promise<{stdout:string}>;
const intentSchema=z.object({enabled:z.boolean(),identity:z.string().optional(),serviceIdentity:z.string().optional(),project:z.string().optional(),service:z.string().optional()});
const missing=(e:unknown)=>e instanceof Error && 'code' in e && e.code==='ENOENT';

const execute = promisify(execFile);
export const scriptHash = (command:string) => createHash('sha256').update(command).digest('hex');
export async function dockerHostPath(path:string, platform = process.platform) {
  if (typeof path !== 'string') return path;
  // Docker Desktop reports VM bind paths, not host paths. Only translate its
  // known host prefixes, and require the translated host path to exist.
  if (platform === 'darwin' && /^\/host_mnt\/(Users|Volumes|private|tmp|var)\//.test(path)) {
    try {
      return await realpath(path.slice('/host_mnt'.length));
    } catch {}
  }
  if (platform === 'win32') {
    const match = /^\/(?:run\/desktop\/mnt\/host|host_mnt|mnt)\/([a-z])\/(.*)$/i.exec(path);
    if (match) return realpath(match[1] + ':/' + match[2]).catch(() => path);
  }
  return realpath(path).catch(() => path);
}
export function projectMount(root:string, mounts:Mount[]) {
  const candidates = (mounts || [])
    .filter(
      (m) => m.Type === 'bind' && typeof m.Source === 'string' && typeof m.Destination === 'string',
    )
    .map((m) => {
      const rel = relative(m.Source, root);
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
      return {
        source: m.Source,
        destination: m.Destination,
        projectDirectory: posix.join(m.Destination, rel.split(sep).join('/')),
      };
    })
    .filter(m=>m!==null);
  return candidates.sort((a, b) => b.source.length - a.source.length)[0] || null;
}
async function executable(name:string) {
  let nvm:string[] = [];
  try {
    nvm = (await readdir(join(homedir(), '.nvm/versions/node')))
      .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => join(homedir(), '.nvm/versions/node', v, 'bin'));
  } catch {}
  const path = [cliEnvironment(null).PATH, join(homedir(), '.docker/bin'), ...nvm].join(delimiter);
  const result = await locateCommand(name, path);
  if (result) return result;
  throw new Error(
    `${name} executable not found. Start Docker Desktop or install your project's package manager.`,
  );
}
function stopManaged(pid: number) {
  if (windows) {
    execFileSync(join(windowsDirectory, 'System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 5000,
    });
  } else process.kill(-pid, 'SIGTERM');
}
export class SourceManager {
  exec:Runner;findExecutable:typeof executable;spawnImpl:typeof spawn;storage:string;legacyStorage:string;
  processes=new Map<string,Managed>();
  inspections=new Map<string,ReturnType<SourceManager['inspectProject']>>();
  constructor({
    exec = execute,
    findExecutable = executable,
    spawnImpl = spawn,
    storage = appData('Piko'),
    legacyStorage = appData('Piko'),
  }: {exec?:Runner;findExecutable?:typeof executable;spawnImpl?:typeof spawn;storage?:string;legacyStorage?:string} = {}) {
    this.exec=exec;this.findExecutable=findExecutable;this.spawnImpl=spawnImpl;this.storage=storage;this.legacyStorage=legacyStorage;
  }
  async scripts(root:string) {
    return developmentScripts(await readProjectPackage(root, true))
      .map(([name, command]) => ({ name, command, hash: scriptHash(command) }));
  }
  async dockerConnection() {
    const binary = await this.findExecutable('docker');
    let endpoint;
    if (process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT) endpoint = process.env.DOCKER_HOST;
    else {
      const context = await this.exec(
        binary,
        ['context', 'inspect', ...(process.env.DOCKER_CONTEXT ? [process.env.DOCKER_CONTEXT] : [])],
        { timeout: 5000, maxBuffer: 100000, env: cliEnvironment(binary) },
      );
      endpoint = JSON.parse(context.stdout)[0]?.Endpoints?.docker?.Host;
    }
    if (typeof endpoint !== 'string' || !(endpoint.startsWith('unix:///') || (windows && /^npipe:\/{4}\.\/pipe\/[\w.-]+$/.test(endpoint))))
      throw new Error(
        'Only a local Docker socket or Windows named pipe is supported. Remote Docker will not be restarted.',
      );
    const env:NodeJS.ProcessEnv = cliEnvironment(binary);
    delete env.DOCKER_CONTEXT;
    delete env.DOCKER_HOST;
    return { binary, endpoint, env };
  }
  async docker(root:string) {
    root = await realpath(root);
    const connection = await this.dockerConnection();
    const run = (args:string[]) =>
      this.exec(connection.binary, ['--host', connection.endpoint, ...args], {
        env: connection.env,
        timeout: 8000,
        maxBuffer: 2000000,
      });
    const ids = (await run(['ps', '-q', '--no-trunc'])).stdout
      .trim()
      .split(/\s+/)
      .filter((id) => /^[a-f0-9]{64}$/.test(id));
    if (ids.length > 100) throw new Error('Too many containers to safely inspect automatically.');
    if (!ids.length) return { ...connection, containers: [] };
    const format =
      '{{json .Id}}\t{{json .Name}}\t{{json .Mounts}}\t{{json .Config.Labels}}\t{{json .Config.Env}}';
    const output = await run(['inspect', '--format', format, ...ids]);
    const containers = [];
    for (const line of output.stdout.trim().split('\n').filter(Boolean)) {
      const [id,name,mounts,labels,environment]=z.tuple([z.string(),z.string(),z.array(mountSchema),z.record(z.string(),z.string()).nullable(),z.array(z.string()).nullable()]).parse(line.split('\t').map(s=>JSON.parse(s)));
      const normalized = await Promise.all(
        mounts.map(async (m) => ({
          ...m,
          Source: m.Type === 'bind' ? await dockerHostPath(m.Source) : m.Source,
        })),
      );
      const mount = projectMount(root, normalized);
      const projectId = createHash('sha256').update(root).digest('hex').slice(0, 20);
      const runtimeTarget = '/piko-source-' + projectId;
      const runtimeSource = await dockerHostPath(join(this.storage, 'source-launchers', projectId));
      const runtimeMount = normalized.find(
        (m) => m.Type === 'bind' && m.Destination === runtimeTarget && m.Source === runtimeSource,
      );
      const preload = (environment || []).find((e) => e.startsWith('NODE_OPTIONS=')) || '';
      const attached =
        !!runtimeMount &&
        (environment || []).includes('PIKO_SOURCE_ROOT=' + mount?.projectDirectory) &&
        preload.includes('--require "' + runtimeTarget + '/register.cjs"');
      if (mount)
        containers.push({
          id,
          name: name.replace(/^\//, ''),
          mount,
          attached,
          compose: labels?.['com.docker.compose.service']
            ? {
                service: labels['com.docker.compose.service'],
                project: labels['com.docker.compose.project'],
                directory: await dockerHostPath(labels['com.docker.compose.project.working_dir']),
                files: await Promise.all(
                  (labels['com.docker.compose.project.config_files'] || '')
                    .split(',')
                    .filter(Boolean)
                    .map((f) => dockerHostPath(f)),
                ),
              }
            : null,
        });
    }
    return { ...connection, containers };
  }
  localStatus(root:string) {
    const item = this.processes.get(root);
    return item
      ? {
          running: item.running,
          script: item.script,
          manager: item.manager,
          output: item.output.slice(-5000),
          exitCode: item.exitCode,
        }
      : { running: false };
  }
  async readIntent(launch:Pick<Launch,'folder'>) {
    try {
      return intentSchema.parse(JSON.parse(await readFile(join(launch.folder, 'linking-intent.json'), 'utf8')));
    } catch (error) {
      if (!missing(error)) throw error;
      // Existing installs can be diagnosed, but never infer recurring restart consent.
      try {
        await access(join(launch.folder, 'compose.piko.json'));
        return { enabled: true };
      } catch (error) {
        if (!missing(error)) throw error;
        return null;
      }
    }
  }
  async saveIntent(launch:Pick<Launch,'folder'>, intent:z.output<typeof intentSchema>) {
    const path = join(launch.folder, 'linking-intent.json');
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(intent), { mode: 0o600 });
    await rename(temporary, path);
  }
  async composeIdentity(connection:{endpoint:string}, compose:Compose, files:string[]) {
    return scriptHash(
      JSON.stringify([
        connection.endpoint,
        compose.project,
        compose.service,
        compose.directory,
        await Promise.all(
          files.map(async (file) => [file, scriptHash(await readFile(file, 'utf8'))]),
        ),
      ]),
    );
  }
  async originalComposeFiles(match:{compose:Compose;mount:{projectDirectory:string}}, launch:Launch) {
    const current = await dockerHostPath(join(launch.folder, 'compose.piko.json'));
    const legacyFolder = await dockerHostPath(
      join(this.legacyStorage, 'source-launchers', launch.projectId),
    );
    const legacy = await dockerHostPath(join(legacyFolder, 'compose.piko.json'));
    const files = [];
    for (const file of match.compose.files) {
      const canonical = await dockerHostPath(file);
      if (canonical === current) continue;
      if (canonical !== legacy) {
        files.push(file);
        continue;
      }
      // Older Piko used a different app-data directory. Compose records every
      // override in its container labels, including that old adapter. Exclude
      // only this known generated file, never an arbitrary similarly named YAML.
      // Refuse a modified override rather than silently dropping user settings.
      const spec = JSON.parse(await readFile(join(legacyFolder, 'launch.json'), 'utf8'));
      const config = parse(await readFile(legacy, 'utf8'));
      const service = config?.services?.[match.compose.service];
      const volume = service?.volumes?.[0];
      const target = '/piko-source-' + launch.projectId;
      const onlyKeys = (value:unknown, keys:string[]) =>
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).every((k) => keys.includes(k));
      const safe =
        spec.projectId === launch.projectId &&
        (await dockerHostPath(spec.root)) === launch.root &&
        onlyKeys(config, ['services']) &&
        onlyKeys(config.services, [match.compose.service]) &&
        onlyKeys(service, ['environment', 'volumes']) &&
        onlyKeys(service.environment, ['NODE_OPTIONS', 'PIKO_SOURCE_ROOT']) &&
        service.environment.PIKO_SOURCE_ROOT === match.mount.projectDirectory &&
        typeof service.environment.NODE_OPTIONS === 'string' &&
        service.environment.NODE_OPTIONS.endsWith(`--require "${target}/register.cjs"`) &&
        Array.isArray(service.volumes) &&
        service.volumes.length === 1 &&
        onlyKeys(volume, ['type', 'source', 'target', 'read_only']) &&
        volume.type === 'bind' &&
        volume.read_only === true &&
        volume.target === target &&
        (await dockerHostPath(volume.source)) === legacyFolder;
      if (!safe)
        throw new Error(
          'The old Piko source override has custom changes or belongs to another project. It was not removed. Review its startup configuration before reconnecting.',
        );
    }
    return files;
  }
  inspect(root:string) {
    // Multiple tab panels poll the same project. Share only in-flight work,
    // never a cached disconnected/attached result after a startup change.
    const inflight=this.inspections.get(root);
    if(!inflight) {
      const task = this.inspectProject(root).finally(() => {
        if (this.inspections.get(root) === task) this.inspections.delete(root);
      });
      this.inspections.set(root, task);
      return task;
    }
    return inflight;
  }
  invalidateInspection(root:string) {
    // Startup changes invalidate in-flight work: later checks must not join an earlier one.
    // Existing callers may finish, but their cleanup cannot remove the replacement check.
    this.inspections.delete(root);
  }
  async inspectProject(root:string) {
    root = await realpath(root);
    const {bundler} = await detectProject(root);
    if (!['vite','webpack'].includes(bundler)) return {
      status: 'ready', bundler, scripts: [], docker: { containers: [] }, local: this.localStatus(root),
      linking: {state: 'browser-only', message: 'Run the project’s usual dev command and open its page in Chrome.'},
    };
    const source = await inspectSourceIntegration(root);
    let docker:{containers:Awaited<ReturnType<SourceManager['docker']>>['containers'];unavailable?:string};
    try {
      const result = await this.docker(root);
      docker = { containers: result.containers };
    } catch (error) {
      docker = { containers: [], unavailable: error instanceof Error ? error.message : 'Docker unavailable.' };
    }
    if (source.status === 'installed')
      return { ...source, legacy: true, docker, scripts: [], local: this.localStatus(root) };
    const launch = await prepareSourceLaunch(root, this.storage);
    const intent = await this.readIntent(launch);
    const linking = !intent?.enabled
      ? { state: 'not-configured' }
      : docker.unavailable
        ? { state: 'unavailable', message: docker.unavailable }
        : !docker.containers.length
          ? {
              state: 'stopped',
              message: 'Source linking is configured. No matching running container was found.',
            }
          : docker.containers.some((c) => c.attached)
            ? { state: 'enabled' }
            : {
                state: 'needs-repair',
                message:
                  'The running container does not include the source adapter. Its startup configuration needs to include Piko.',
              };
    const scripts = await this.scripts(root);
    return {
      ...source,
      status: 'ready',
      changes: [
        'Project files and Git remain unchanged.',
        'External dev adapter prepared. Start with Piko, or use the terminal command.',
        'Only a verified page element confirms source linking.',
      ],
      scripts,
      docker,
      linking,
      local: this.localStatus(root),
      terminal: windows && scripts[0] ? "piko source run --project '" + root.replaceAll("'", "''") + "' -- npm run '" + scripts[0].name.replaceAll("'", "''") + "'" : scripts[0]
        ? `cd ${shellQuote(root)} && env PIKO_SOURCE_ROOT=${shellQuote(root)} NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }"${shellQuote(sourceEnvironment(launch, {}).NODE_OPTIONS)} npm run ${shellQuote(scripts[0].name)}`
        : null,
    };
  }
  async activateDocker(root:string, id:string, disable = false) {
    root = await realpath(root);
    const result = await this.docker(root),
      match = result.containers.find((c) => c.id === id);
    if (!match) throw new Error('Container changed or stopped. Analyze again.');
    const c = match.compose;
    if (
      !c?.files.length ||
      !isAbsolute(c.directory || '') ||
      !c.project ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(c.service || '')
    )
      throw new Error(
        'Only an identifiable local Compose service can be activated without editing project files.',
      );
    const launch = await prepareSourceLaunch(root, this.storage);
    const override = join(launch.folder, 'compose.piko.json');
    const files = await this.originalComposeFiles({...match,compose:c}, launch);
    if (!files.length) throw new Error('Original Compose files are unavailable.');
    for (const f of files) {
      if (!isAbsolute(f)) throw new Error('Compose paths must be absolute.');
      await access(f);
    }
    // Also guard the old override we are about to exclude. If somebody edits it
    // during preparation, do not silently discard those edits on recreation.
    const currentOverride = await dockerHostPath(override);
    const identityFiles = c.files.filter((f) => f !== currentOverride);
    const identity = await this.composeIdentity(result, c, identityFiles);
    const run = (args:string[]) =>
      this.exec(result.binary, ['--host', result.endpoint, ...args], {
        env: result.env,
        timeout: 60000,
        maxBuffer: 2000000,
      });
    const base = [
      'compose',
      '--project-directory',
      c.directory,
      '-p',
      c.project,
      ...files.flatMap((f) => ['-f', f]),
    ];
    // Resolve the original service before adding an override. Do not print its environment.
    const resolved = z.object({services:z.record(z.string(),z.looseObject({volumes:z.array(z.union([z.string(),z.looseObject({target:z.string().optional()})])).optional(),environment:z.record(z.string(),z.string()).nullish()}))}).parse(JSON.parse((await run([...base, 'config', '--format', 'json'])).stdout));
    const service = resolved.services?.[c.service];
    if (!service) throw new Error('Compose service no longer exists.');
    // Compose resolves .env, env_file and substitutions; hashing only YAML files
    // would miss changed commands, ports, mounts or environment from those inputs.
    const serviceIdentity = scriptHash(JSON.stringify(service));
    const target = '/piko-source-' + launch.projectId;
    if (!disable) {
      if ((service.volumes || []).some((v) => typeof v === 'object' && v.target === target))
        throw new Error('Piko runtime mount conflicts with the original service.');
      await chmod(launch.folder, 0o755);
      for (const name of [
        'launch.json',
        'register.cjs',
        'source-runtime.cjs',
        'source-loader.cjs',
        'vite.config.mjs',
        'webpack.config.cjs',
      ])
        await chmod(join(launch.folder, name), 0o644);
      const env = sourceEnvironment(
        launch,
        service.environment || {},
        match.mount.projectDirectory,
        target + '/register.cjs',
      );
      await writeFile(
        override,
        stringify({
          services: {
            [c.service]: {
              environment: {
                NODE_OPTIONS: env.NODE_OPTIONS,
                PIKO_SOURCE_ROOT: env.PIKO_SOURCE_ROOT,
              },
              volumes: [{ type: 'bind', source: launch.folder, target, read_only: true }],
            },
          },
        }),
        { mode: 0o600 },
      );
    }
    // Resolve before changing anything; only one selected service, no build/pull/dependencies.
    const args = [...base, ...(disable ? [] : ['-f', override])];
    await run([...args, 'config', '--quiet']);
    const latest = await this.docker(root);
    if (!latest.containers.some((x) => x.id === id))
      throw new Error('Container changed while preparing activation. Analyze again.');
    if ((await this.composeIdentity(latest, c, identityFiles)) !== identity)
      throw new Error('Startup configuration changed. Analyze again.');
    await run([
      ...args,
      'up',
      '-d',
      '--no-deps',
      '--no-build',
      '--pull',
      'never',
      '--force-recreate',
      c.service,
    ]);
    await this.saveIntent(launch, {
      enabled: !disable,
      identity,
      serviceIdentity,
      project: c.project,
      service: c.service,
    });
    return {
      status: disable ? 'disabled' : 'starting',
      message: disable
        ? 'Original Compose startup restored. Refresh the page.'
        : 'Selected Compose service recreated with the external adapter. Refresh the page and select an element to verify.',
    };
  }
  async startLocal(root:string, manager:string, script:string, expectedHash:string) {
    root = await realpath(root);
    if (!['npm', 'pnpm', 'yarn'].includes(manager)) throw new Error('Choose npm, pnpm or yarn.');
    if (this.processes.get(root)?.running)
      throw new Error('A Piko-managed dev server is already running. Stop it first.');
    const selected = (await this.scripts(root)).find((s) => s.name === script);
    if (!selected || selected.hash !== expectedHash)
      throw new Error('Dev script changed or is unavailable. Analyze again before starting.');
    const binary = await this.findExecutable(manager);
    if (/\bsudo\b/.test(selected.command))
      throw new Error(
        'This script uses sudo and may discard the dev environment. Choose a non-sudo dev script.',
      );
    const launch = await prepareSourceLaunch(root, this.storage);
    const command = invocation(binary, ['run', script]);
    const child = this.spawnImpl(command.file, command.args, {
      cwd: root,
      env: sourceEnvironment(launch, cliEnvironment(binary)),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const item:Managed = { child, running: true, manager, script, output: '', exitCode: null };
    this.processes.set(root, item);
    const append = (chunk:string|Buffer) => {
      item.output = (item.output + chunk.toString()).slice(-10000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (error) => {
      item.running = false;
      append(error.message);
    });
    child.on('exit', (code) => {
      item.running = false;
      item.exitCode = code;
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    return {
      status: 'started',
      message:
        'Dev command started (not yet verified ready). Refresh status to see logs. Existing servers are never killed automatically.',
      local: this.localStatus(root),
    };
  }
  async stopLocal(root:string) {
    root = await realpath(root);
    const item = this.processes.get(root);
    if (!item?.running)
      return {
        status: 'stopped',
        message: 'No Piko-managed dev server is running for this project.',
      };
    if(!item.child.pid) throw Error('The managed process has no PID.');
    stopManaged(item.child.pid);
    return { status: 'stopping', message: 'Stopping only the dev process group started by Piko.' };
  }
  close() {
    for (const item of this.processes.values())
      if (item.running && item.child.pid) {
        try {
          stopManaged(item.child.pid);
        } catch {}
      }
  }
}
