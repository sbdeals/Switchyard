import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { createApp } from '../src/server.js';
import type { Approval, State } from '../src/model.js';
import type { Store } from '../src/store.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

export async function sandbox() {
  const path = await mkdtemp(join(tmpdir(), 'jarvis-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return realpath(path);
}

export async function listen(server: Server, protocol = 'http') {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return protocol + '://127.0.0.1:' + (server.address() as AddressInfo).port;
}

type ResponseBody = State & {
  result: unknown;
  approval: Approval;
  audit: Awaited<ReturnType<Store['audit']>>;
  message: string;
};

export async function launch(env: NodeJS.ProcessEnv = {}) {
  const app = await createApp({ API_TOKEN: 'test-token', ...env });
  const base = await listen(app.server);
  cleanups.push(app.close);

  async function api(path: string, body?: unknown, expected = 200) {
    const response = await fetch(base + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
    });
    const data = await response.json() as ResponseBody;
    expect(response.status, path + ': ' + JSON.stringify(data)).toBe(expected);
    return data;
  }

  return { ...app, base, api, command: (command: string, code?: number) => api('command', { command }, code) };
}
