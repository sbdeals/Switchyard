import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HttpError, parseJSON } from './http.js';

const contact = z.strictObject({
  name: z.string().min(1).max(100),
  email: z.string().max(255).optional(),
  phone: z.string().max(64).optional()
});

function checkedPath(value: string) {
  if (!value || value.includes('\0') || value.split(/[\\/]/).includes('..') ||
      (sep === '/' && (value.includes('\\') || /^[a-z]:/i.test(value)))) {
    throw new HttpError(400, 'Invalid context path');
  }
  return resolve(value);
}

async function checkEntry(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info?.isSymbolicLink()) throw new HttpError(400, 'Context symlinks are not allowed');
  return info;
}

// Walk before creating anything. On Linux hold the parent directory open so a
// rename during a read, append or atomic replacement cannot redirect the I/O.
async function withDirectory<T>(dir: string, create: boolean, run: (path: string) => Promise<T>) {
  let parent = parse(dir).root;
  let handle: FileHandle | undefined;
  try {
    for (const part of dir.slice(parent.length).split(sep).filter(Boolean)) {
      const next = join(parent, part);
      const entry = await checkEntry(next);
      if (!entry && create) await mkdir(next, { mode: 0o700 });
      else if (!entry?.isDirectory()) throw new HttpError(400, 'Invalid context directory');
      if (process.platform === 'linux') {
        const previous = handle;
        handle = await open(next, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        parent = '/proc/self/fd/' + handle.fd;
        await previous?.close();
      } else parent = next;
    }
    return await run(parent);
  } finally {
    await handle?.close();
  }
}

export function withFilePath<T>(value: string, create: boolean, run: (path: string) => Promise<T>) {
  const absolute = checkedPath(value);
  if (value.endsWith(sep) || basename(value) === '.') throw new HttpError(400, 'Invalid context path');
  return withDirectory(dirname(absolute), create, async parent => {
    const path = join(parent, basename(absolute));
    const entry = await checkEntry(path);
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new HttpError(400, 'Expected a regular file');
    return run(path);
  });
}

export function withFile<T>(value: string, flags: number, run: (file: FileHandle) => Promise<T>, create = false) {
  return withFilePath(value, create, async path => {
    const file = await open(path, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new HttpError(400, 'Expected a regular file');
      return await run(file);
    } finally {
      await file.close();
    }
  });
}

export function readJSON(value: string, maxMiB = 1, create = false) {
  return withFile(value, constants.O_RDONLY, async file => {
    const limit = maxMiB * 1024 * 1024;
    const tooLarge = () => new HttpError(413, 'File exceeds ' + maxMiB + ' MiB');
    if ((await file.stat()).size > limit) throw tooLarge();
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > limit) throw tooLarge();
      chunks.push(chunk);
    }
    try {
      return parseJSON(Buffer.concat(chunks, bytes), 262_144);
    } catch {
      throw new HttpError(400, 'Invalid JSON file');
    }
  }, create);
}

export async function lookupContact(value: string | undefined, query: string) {
  if (!value) throw new HttpError(409, 'CONTACTS_FILE is not configured');
  // Fail on the first bad record instead of collecting an error for every
  // element of a malformed file.
  const rows = z.array(z.unknown()).parse(await readJSON(value));
  const matches: z.infer<typeof contact>[] = [];
  const needle = query.toLowerCase();
  for (const row of rows) {
    const item = contact.parse(row);
    if (matches.length < 20 && item.name.toLowerCase().includes(needle)) matches.push(item);
  }
  return matches;
}

const run = promisify(execFile);
export async function repoStatus(value?: string) {
  if (!value) throw new HttpError(409, 'REPO_CONTEXT_PATH is not configured');
  return withDirectory(checkedPath(value), false, async cwd => {
    if (!(await checkEntry(join(cwd, '.git')))?.isDirectory()) {
      throw new HttpError(400, 'Expected a Git repository root with a .git directory');
    }
    for (const part of ['config', 'HEAD', 'index', 'refs', 'objects', 'objects/info', 'info', 'packed-refs']) {
      await checkEntry(join(cwd, '.git', part));
    }
    for (const part of ['commondir', 'objects/info/alternates']) {
      if (await checkEntry(join(cwd, '.git', part))) throw new HttpError(400, 'External Git storage is not supported');
    }
    const git = async (...args: string[]) => {
      const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null', ...args, '--'], {
        cwd, timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_DIR: '.git', GIT_WORK_TREE: '.', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }
      });
      return stdout.trimEnd();
    };
    // Even a read-only git status can invoke configured clean/process filters.
    const keys = await git('config', '--file', '.git/config', '--no-includes', '--name-only', '-z', '--list');
    if (keys.split('\0').some(key => /^(?:(?:filter|include|includeif)\.|extensions\.worktreeconfig$)/i.test(key))) {
      throw new HttpError(400, 'Unsupported local Git configuration');
    }
    const branch = await git('branch', '--show-current');
    const status = await git('status', '--short', '--ignore-submodules=all');
    const commits = await git('log', '-5', '--oneline', '--no-show-signature').catch(() => '');
    return { branch: branch || 'detached HEAD', status, commits: commits ? commits.split('\n') : [] };
  });
}
