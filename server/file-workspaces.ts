import { mkdir, readdir, lstat, realpath, open, writeFile, rename, rm } from 'node:fs/promises';
import { constants, createWriteStream } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import yauzl from 'yauzl';
import yazl from 'yazl';
import {z} from 'zod';
const workspace=z.object({id:z.string(),session:z.string(),name:z.string(),entry:z.string()});
type Workspace=z.output<typeof workspace>&{path:string};
interface Download {file:string;name:string;expires:number}
interface Preview {token:string;origin:string;server:ReturnType<typeof createServer>;downloads:Map<string,Download>}

export const workspaceLimits = Object.freeze({
  bytes: 100 * 1024 * 1024,
  entries: 2000,
  zip: 25 * 1024 * 1024,
  html: 10 * 1024 * 1024,
});
const html = /\.html?$/i;
const validID = /^[a-zA-Z0-9-]{1,80}$/;
const skip = (name:string) => name.startsWith('.') || ['node_modules', '__MACOSX'].includes(name);
const mime:Readonly<Partial<Record<string,string>>> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.webmanifest': 'application/manifest+json',
};

function safeRelative(name:unknown) {
  if (
    typeof name !== 'string' ||
    name.length > 1024 ||
    /[\\\x00-\x1f:]/.test(name) ||
    name.startsWith('/')
  )
    throw new Error('Unsafe workspace path.');
  const parts = name.replace(/\/$/, '').split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error('Unsafe workspace path.');
  if (process.platform === 'win32' && parts.some(part => /[<>"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw Error('Unsupported Windows filename.');
  return parts;
}
function inside(root:string, path:string) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}
async function readRegular(root:string, name:string, limit:number = workspaceLimits.bytes) {
  if ((await lstat(root)).isSymbolicLink())
    throw new Error('Symbolic workspace roots are not supported.');
  root = await realpath(root);
  const parts = safeRelative(name);
  if (parts.some(skip)) throw new Error('Hidden files and dependency folders are excluded.');
  let target = root;
  for (const part of parts) {
    target = join(target, part);
    if ((await lstat(target)).isSymbolicLink())
      throw new Error('Symbolic links are not supported.');
  }
  if (!inside(root, await realpath(target))) throw new Error('File is outside the workspace.');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit)
      throw new Error('Workspace file is too large or is not a regular file.');
    // Bounded read even if another process grows the file during the operation.
    const chunks = [];
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('Workspace exceeds the size limit.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    await file.close();
  }
}
async function filesIn(root:string) {
  const files:string[] = [];
  let entries = 0,
    bytes = 0;
  async function walk(folder:string, depth = 0) {
    if (depth > 32) throw new Error('Folder nesting exceeds 32 levels.');
    for (const item of await readdir(join(root, folder), {
      withFileTypes: true,
    })) {
      if (skip(item.name)) continue;
      if (++entries > workspaceLimits.entries)
        throw new Error('Use a folder with at most 2,000 entries.');
      const name = folder ? `${folder}/${item.name}` : item.name;
      safeRelative(name);
      const info = await lstat(join(root, name));
      if (info.isSymbolicLink()) throw new Error(`Symbolic links are not supported: ${name}`);
      if (info.isDirectory()) await walk(name, depth + 1);
      else {
        if (!info.isFile()) throw new Error(`Not a regular file: ${name}`);
        bytes += info.size;
        if (bytes > workspaceLimits.bytes) throw new Error('Use a workspace smaller than 100 MB.');
        files.push(name);
      }
    }
  }
  await walk('');
  return files.sort();
}
async function extractZip(source:string, target:string) {
  const info = await lstat(source);
  if (info.size > workspaceLimits.zip) throw new Error('Choose a ZIP smaller than 25 MB.');
  const zip = await yauzl.openPromise(source, {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  let entries = 0,
    expanded = 0;
  const names = new Set();
  try {
    for await (const entry of zip.eachEntry()) {
      if (++entries > workspaceLimits.entries)
        throw new Error('ZIP contains more than 2,000 entries.');
      const parts = safeRelative(entry.fileName);
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (type && type !== 0o100000 && type !== 0o040000)
        throw new Error('ZIP contains a symbolic link or special file.');
      if (entry.generalPurposeBitFlag & 1)
        throw new Error('Encrypted ZIP files are not supported.');
      expanded += entry.uncompressedSize;
      if (expanded > workspaceLimits.bytes) throw new Error('Expanded ZIP exceeds 100 MB.');
      if (parts.some(skip)) continue;
      const name = parts.join('/');
      const key = name.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new Error('ZIP contains duplicate file paths.');
      names.add(key);
      const path = join(target, name);
      if (entry.fileName.endsWith('/')) {
        await mkdir(path, { recursive: true, mode: 0o700 });
        continue;
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      let actual = 0;
      const stream = await zip.openReadStreamPromise(entry);
      await pipeline(
        stream,
        new Transform({
          transform(chunk, encoding, done) {
            actual += chunk.length;
            done(actual > entry.uncompressedSize ? new Error('Invalid ZIP size.') : null, chunk);
          },
        }),
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      );
    }
  } finally {
    zip.close();
  }
}

/** Session-owned copies, never registered projects; the host owns their lifecycle. */
export class FileWorkspaces {
  base:string;
  servers=new Map<string,Preview>();
  starting=new Map<string,Promise<Preview>>();
  constructor(storage:string) {
    this.base = join(storage, 'html-workspaces');
  }
  directory(id:string) {
    if (!validID.test(id)) throw new Error('Invalid workspace ID.');
    return join(this.base, id);
  }
  async import(session:string, source:string) {
    if (!validID.test(session) || typeof source !== 'string' || !isAbsolute(source))
      throw new Error('Invalid HTML selection.');
    const selected = await lstat(source);
    if (selected.isSymbolicLink()) throw new Error('Choose a file or folder, not a symbolic link.');
    source = await realpath(source);
    const id = randomUUID(),
      directory = this.directory(id),
      root = join(directory, 'files');
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
      if (selected.isDirectory()) {
        const files = await filesIn(source);
        let total = 0;
        for (const name of files) {
          const data = await readRegular(source, name, workspaceLimits.bytes - total);
          total += data.length;
          const destination = join(root, name);
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          await writeFile(destination, data, { flag: 'wx', mode: 0o600 });
        }
      } else if (selected.isFile() && /\.zip$/i.test(source)) await extractZip(source, root);
      else if (selected.isFile() && html.test(source)) {
        await writeFile(
          join(root, basename(source)),
          await readRegular(dirname(source), basename(source), workspaceLimits.html),
          { flag: 'wx', mode: 0o600 },
        );
      } else throw new Error('Choose an HTML file, a folder, or a ZIP.');
      const files = await filesIn(root),
        entries = files.filter((name) => html.test(name));
      if (!entries.length)
        throw new Error(
          'No HTML file found. Choose a folder or ZIP containing an .html or .htm file.',
        );
      const entry =
        entries.find((name) => /^index\.html?$/i.test(name)) ||
        entries.find((name) => /(^|\/)index\.html?$/i.test(name)) ||
        entries[0];
      const meta = {
        id,
        session,
        name: basename(source).replace(/\.zip$/i, ''),
        entry,
      };
      await writeFile(join(directory, 'workspace.json'), JSON.stringify(meta), {
        flag: 'wx',
        mode: 0o600,
      });
      return await this.describe(session, id);
    } catch (error) {
      await this.stop(id);
      // Only this newly created, randomly named directory is rolled back.
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async metadata(session:string, id:string) {
    const directory = this.directory(id);
    if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid workspace directory.');
    const meta = workspace.parse(JSON.parse((await readRegular(directory, 'workspace.json', 8192)).toString()));
    if (meta.session !== session || meta.id !== id)
      throw new Error('This HTML workspace belongs to another chat.');
    const path = join(await realpath(directory), 'files');
    if ((await lstat(path)).isSymbolicLink() || (await realpath(path)) !== path)
      throw new Error('Invalid workspace root.');
    return { ...meta, path };
  }
  async editingRoot(session:string, id:string, requested:string) {
    const meta = await this.metadata(session, id);
    if (requested !== meta.path) throw new Error('Select this chat’s HTML workspace.');
    return meta.path;
  }
  async describe(session:string, id:string, entry?:string) {
    const meta = await this.metadata(session, id);
    const files = await filesIn(meta.path),
      entries = files.filter((name) => html.test(name));
    if (!entries.length) throw new Error('This workspace no longer contains an HTML file.');
    if (entry !== undefined && !entries.includes(entry))
      throw new Error('Choose an HTML entry from this workspace.');
    const chosen = entry || (entries.includes(meta.entry) ? meta.entry : entries[0]);
    if (chosen !== meta.entry) {
      meta.entry = chosen;
      const path = join(this.directory(id), 'workspace.json');
      await writeFile(
        path + '.tmp',
        JSON.stringify({ id, session, name: meta.name, entry: chosen }),
        { mode: 0o600 },
      );
      await rename(path + '.tmp', path);
    }
    const preview = await this.preview(meta);
    return {
      id,
      name: meta.name,
      path: meta.path,
      entry: chosen,
      entries,
      fileCount: files.length,
      url: `${preview.origin}/__piko/${preview.token}/${chosen.split('/').map(encodeURIComponent).join('/')}`,
    };
  }
  async preview(meta:Workspace) {
    const ready=this.servers.get(meta.id) ?? this.starting.get(meta.id);
    if (ready) return ready;
    const start = this.startPreview(meta);
    this.starting.set(meta.id, start);
    try {
      return await start;
    } finally {
      this.starting.delete(meta.id);
    }
  }
  async startPreview(meta:Workspace):Promise<Preview> {
    const token = randomBytes(24).toString('hex'),
      cookie = `piko_${token.slice(0, 12)}`;
    const downloads = new Map<string,Download>();
    let origin:string;
    const server = createServer(async (req, res) => {
      try {
        if (
          req.headers.host !== new URL(origin).host ||
          (req.method!=='GET' && req.method!=='HEAD')
        ) {
          res.writeHead(403).end();
          return;
        }
        const url = new URL(req.url || '/', origin);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        const prefix = `/__piko/${token}/`;
        if (url.pathname.startsWith(prefix)) {
          const path = decodeURIComponent(url.pathname.slice(prefix.length));
          safeRelative(path);
          res.setHeader('Set-Cookie', `${cookie}=${token}; HttpOnly; SameSite=Strict; Path=/`);
          res
            .writeHead(302, {
              Location: '/' + path.split('/').map(encodeURIComponent).join('/'),
            })
            .end();
          return;
        }
        const exportKey = url.pathname.startsWith('/__piko_export/')
          ? url.pathname.slice('/__piko_export/'.length)
          : null;
        const download=exportKey && downloads.get(exportKey);
        if (exportKey && download) {
          if (download.expires < Date.now()) {
            downloads.delete(exportKey);
            res.writeHead(410).end();
            return;
          }
          const data = await readRegular(
            this.directory(meta.id),
            download.file,
            workspaceLimits.bytes + 4 * 1024 * 1024,
          );
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${download.name}"`,
            'Content-Length': data.length,
          });
          res.end(req.method === 'HEAD' ? undefined : data);
          return;
        }
        if (
          !(req.headers.cookie || '')
            .split(';')
            .some((value) => value.trim() === `${cookie}=${token}`)
        ) {
          res.writeHead(403).end();
          return;
        }
        if (req.headers.origin && req.headers.origin !== origin) {
          res.writeHead(403).end();
          return;
        }
        let name = decodeURIComponent(url.pathname.slice(1));
        if (!name || name.endsWith('/')) name += 'index.html';
        const data = await readRegular(meta.path, name);
        res.writeHead(200, {
          'Content-Type': mime[extname(name).toLowerCase()] || 'application/octet-stream',
          'Content-Length': data.length,
        });
        res.end(req.method === 'HEAD' ? undefined : data);
      } catch {
        if (!res.headersSent) res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    server.unref();
    const addr=server.address();
    if(!addr||typeof addr==='string') throw Error('Expected a local preview TCP port.');
    origin=`http://127.0.0.1:${addr.port}`;
    const state={origin,server,token,downloads};
    this.servers.set(meta.id, state);
    return state;
  }
  async export(session:string, id:string) {
    const meta = await this.metadata(session, id),
      files = await filesIn(meta.path);
    const key = randomBytes(24).toString('hex'),
      file = `export-${key}.zip`,
      output = join(this.directory(id), file);
    const zip = new yazl.ZipFile();
    const completed = pipeline(
      zip.outputStream,
      createWriteStream(output, { flags: 'wx', mode: 0o600 }),
    );
    // Attach immediately so an I/O error while reading input cannot be unhandled.
    completed.catch(() => {});
    try {
      let total = 0;
      for (const name of files) {
        const data = await readRegular(meta.path, name, workspaceLimits.bytes - total);
        total += data.length;
        zip.addBuffer(data, name, { mode: 0o100644 });
      }
      zip.end();
      await completed;
      const preview = await this.preview(meta);
      // Retain one generated export per workspace; the editable copy is never removed.
      for (const previous of preview.downloads.values())
        await rm(join(this.directory(id), previous.file), { force: true });
      preview.downloads.clear();
      preview.downloads.set(key, {
        file,
        name: `${meta.name.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 100)}-edited.zip`,
        expires: Date.now() + 3600000,
      });
      return `${preview.origin}/__piko_export/${key}`;
    } catch (error) {
      if(zip.outputStream instanceof Transform) zip.outputStream.destroy(error instanceof Error ? error : Error('Export failed.'));
      await completed.catch(() => {});
      await rm(output, { force: true });
      throw error;
    }
  }
  async stop(id:string) {
    const preview = this.servers.get(id);
    if (preview) {
      preview.server.closeAllConnections();
      await new Promise<void>((resolve,reject) => preview.server.close(e=>e?reject(e):resolve()));
      this.servers.delete(id);
    }
  }
  async close() {
    await Promise.all([...this.servers.keys()].map((id) => this.stop(id)));
  }
}
