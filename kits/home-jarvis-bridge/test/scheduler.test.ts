import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { sandbox } from './harness.js';

it('runs the scheduler loop at local 9 AM, once despite repeated ticks', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(2025, 0, 1, 8, 59, 45));
  const app = await createApp({ API_TOKEN: 'scheduler' });
  try {
    const { bridge } = app;
    await bridge.submit('Enable coffee warmup');
    await bridge.decide(bridge.store.state.approvals[0].id, true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.devices()[0].state).toBe('off');
    await vi.advanceTimersByTimeAsync(40_000);
    expect(bridge.devices()[0].state).toBe('on');
    const events = await bridge.store.audit(100, null);
    expect(events.filter(event => event.event === 'routine.run')).toMatchObject([
      { details: { source: 'scheduler', id: 'coffee_warmup' } }
    ]);
  } finally {
    await app.close();
    vi.useRealTimers();
  }
});

it('pages the append-only audit log across UTF-8 and chunk boundaries', async () => {
  const file = join(await sandbox(), 'state.json');
  const store = await Store.open({ STATE_FILE: file });
  const lines = Array.from({ length: 90 }, (_, index) => index + ' → ' + 'é'.repeat(900));
  for (const message of lines) await store.log('event', message);
  const first = await store.audit(37, null);
  const second = await store.audit(80, first.at(-1)!.id);
  expect([...first, ...second].map(entry => entry.message)).toEqual(lines.reverse());
});

it('fails closed on corrupt persisted state without overwriting the file', async () => {
  const file = join(await sandbox(), 'state.json');
  await writeFile(file, '{"routines":');
  await expect(Store.open({ STATE_FILE: file })).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe('{"routines":');
});
