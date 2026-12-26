import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HttpError } from './http.js';

const contacts = z.array(z.strictObject({
  name: z.string().min(1).max(100),
  email: z.string().max(255).optional(),
  phone: z.string().max(64).optional()
}));

// A configured path grants access to exactly one file or repository. Commands
// never supply a path. Reject parent navigation and symlinks in any component.
async function checkedPath(value: string) {
  if (value.split(/[\\/]/).includes('..') || value.includes('\0')) {
    throw new HttpError(400, 'Invalid context path');
  }
  const absolute = resolve(value);
  if ((await realpath(absolute)) !== absolute) throw new HttpError(400, 'Context symlinks are not allowed');
  return absolute;
}

export async function lookupContact(value: string | undefined, query: string) {
  if (!value) throw new HttpError(409, 'CONTACTS_FILE is not configured');
  const path = await checkedPath(value);
  if (!(await lstat(path)).isFile()) throw new HttpError(400, 'Expected a contacts file');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if ((await file.stat()).size > 1024 * 1024) throw new HttpError(413, 'Contacts file exceeds 1 MiB');
    return contacts.parse(JSON.parse(await file.readFile('utf8')))
      .filter(c => c.name.toLowerCase().includes(query.toLowerCase())).slice(0, 20);
  } finally {
    await file.close();
  }
}

const run = promisify(execFile);
export async function repoStatus(value?: string) {
  if (!value) throw new HttpError(409, 'REPO_CONTEXT_PATH is not configured');
  const cwd = await checkedPath(value);
  if (!(await lstat(resolve(cwd, '.git')).catch(() => null))?.isDirectory()) {
    throw new HttpError(400, 'Expected a Git repository root with a .git directory');
  }
  const git = async (...args: string[]) => {
    const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }
    });
    return stdout.trimEnd();
  };
  const branch = await git('branch', '--show-current');
  const status = await git('status', '--short', '--ignore-submodules=all');
  const commits = await git('log', '-5', '--oneline', '--no-show-signature').catch(() => '');
  return { branch: branch || 'detached HEAD', status, commits: commits ? commits.split('\n') : [] };
}
