import { execFileSync } from 'node:child_process';
import { link, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Bridge } from '../src/bridge.js';
import { lookupContact, repoStatus } from '../src/context.js';
import { validCron } from '../src/cron.js';
import { Device, initialState, Schedule, State } from '../src/model.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { launch, listen, sandbox } from './harness.js';

it('rejects invalid MQTT names for both publishing and subscription, including Unicode controls', () => {
  const device = initialState().devices[0];
  for (const topic of ['a/+', 'a/#', 'a\0b', 'x\r\ny', 'topic\n', 'a\tb', 'a\x1bb', 'a\x7f', '\x85',
    'line\u2028two', 'line\u2029two', 'a\ud800', 'a\udc00']) {
    expect(Device.safeParse({ ...device, mqttTopic: topic }).success).toBe(false);
    expect(Device.safeParse({ ...device, metadata: { ...device.metadata, statusTopic: topic } }).success).toBe(false);
  }
  expect(Device.parse({ ...device, mqttTopic: 'house/💡/on' }).mqttTopic).toBe('house/💡/on');
});

it('does not allow ambiguous registry entries or extra secret-bearing metadata', () => {
  const state = initialState();
  expect(() => initialState([{ id: 'desk_plug' }, { id: 'desk_plug' }])).toThrow();
  expect(() => initialState([{ id: 'desk_plug', mqttTopic: state.devices[0].mqttTopic }])).toThrow();
  expect(() => initialState([{ id: 'porch_light', metadata: { token: 'private' } }])).toThrow();
  expect(() => State.parse({ ...state, routines: [...state.routines, state.routines[0]] })).toThrow();
  expect(() => State.parse({ ...state, devices: [...state.devices, state.devices[0]] })).toThrow();
});

it('keeps misleading control characters and oversized expressions out of approval summaries', () => {
  const spec = { name: 'Test', enabled: true, actions: initialState().routines[0].actions, cron: '0 9 * * *' };
  expect(Schedule.safeParse({ ...spec, name: 'Test\u202eFFO' }).success).toBe(false);
  expect(Schedule.safeParse({ ...spec, name: 'Test\nApprove' }).success).toBe(false);
  expect(validCron('0\n9 * * *')).toBe(false);
  expect(validCron('0' + ' '.repeat(160) + '9 * * *')).toBe(false);
});

it('rejects parent traversal, nulls and Windows path tricks before touching any files', async () => {
  const root = await sandbox();
  for (const suffix of ['/nested/../state', '/state\0file', '/..\\file', '/drive\\state']) {
    const path = root + suffix;
    await expect(Store.open({ STATE_FILE: path })).rejects.toThrow(/Invalid context/);
    await expect(Store.open({ DEVICES_FILE: path })).rejects.toThrow(/Invalid context/);
    await expect(lookupContact(path, 'A')).rejects.toThrow(/Invalid context/);
    await expect(repoStatus(path)).rejects.toThrow(/Invalid context/);
  }
  expect(await readdir(root)).toEqual([]);
});

it('rejects symlinked directories, final symlinks and hard links for context, state and audit', async () => {
  const root = await sandbox();
  const outside = await sandbox();
  const path = join(root, 'path');
  await symlink(outside, path);
  await expect(Store.open({ STATE_FILE: join(path, 'new', 'state.json') })).rejects.toThrow(/symlinks/);
  await expect(Store.open({ DEVICES_FILE: join(path, 'devices.json') })).rejects.toThrow(/symlinks/);
  await expect(lookupContact(join(path, 'contacts.json'), 'Alex')).rejects.toThrow(/symlinks/);
  await expect(repoStatus(path)).rejects.toThrow(/symlinks/);
  expect(await readdir(outside)).toEqual([]);

  const target = join(outside, 'private');
  await writeFile(target, '[]');
  await symlink(target, join(root, 'link'));
  await link(target, join(root, 'hard'));
  for (const name of ['link', 'hard']) {
    const file = join(root, name);
    await expect(Store.open({ STATE_FILE: file })).rejects.toThrow();
    await expect(Store.open({ DEVICES_FILE: file })).rejects.toThrow();
    await expect(lookupContact(file, 'Alex')).rejects.toThrow();
  }
  const file = join(root, 'state');
  await symlink(target, file + '.audit.jsonl');
  await expect(Store.open({ STATE_FILE: file })).rejects.toThrow(/symlinks/);
  expect(await readFile(target, 'utf8')).toBe('[]');
});

it('rechecks state and audit paths on every use, including after directory replacement', async () => {
  const root = await sandbox();
  const dir = join(root, 'state-dir');
  const outside = await sandbox();
  const file = join(dir, 'state');
  const store = await Store.open({ STATE_FILE: file });
  await symlink(outside, file);
  await symlink(join(outside, 'audit'), file + '.audit.jsonl');
  async function check() {
    await expect(store.update(draft => { draft.routines[0].enabled = true; })).rejects.toThrow(/symlinks/);
    expect(store.state.routines[0].enabled).toBe(false);
    await expect(store.log('event', 'message')).rejects.toThrow(/symlinks/);
    await expect(store.audit(1, null)).rejects.toThrow(/symlinks/);
    expect(await readdir(outside)).toEqual([]);
  }
  await check();
  await rename(dir, dir + '-old');
  await symlink(outside, dir);
  await check();
});

it('bounds local JSON, rejects prototype keys and refuses unbounded audit records', async () => {
  const path = join(await sandbox(), 'data');
  await writeFile(path, JSON.stringify(Array(5000).fill(null)));
  await expect(lookupContact(path, 'Alex')).rejects.toMatchObject({ issues: [{ path: [] }] });
  await expect(Store.open({ DEVICES_FILE: path })).rejects.toMatchObject({ issues: [{ code: 'too_big' }] });
  const state = { ...initialState(), approvals: Array(501).fill(null) };
  await writeFile(path, JSON.stringify(state));
  await expect(Store.open({ STATE_FILE: path })).rejects.toMatchObject({ issues: [{ code: 'too_big' }] });
  await writeFile(path, Buffer.alloc(1024 * 1024 + 1));
  await expect(lookupContact(path, 'Alex')).rejects.toMatchObject({ status: 413 });
  await expect(Store.open({ DEVICES_FILE: path })).rejects.toMatchObject({ status: 413 });
  await writeFile(path, Buffer.alloc(8 * 1024 * 1024 + 1));
  await expect(Store.open({ STATE_FILE: path })).rejects.toMatchObject({ status: 413 });
  await writeFile(path, '[{"id":"desk_plug","__proto__":{"requiresApproval":false}}]');
  await expect(Store.open({ DEVICES_FILE: path })).rejects.toThrow(/Invalid JSON/);
  const file = path + '-state';
  const store = await Store.open({ STATE_FILE: file });
  await expect(store.log('event', 'x'.repeat(65536))).rejects.toMatchObject({ status: 413 });
  await writeFile(file + '.audit.jsonl', 'x'.repeat(3 * 65536));
  await expect(store.audit(1, null)).rejects.toThrow(/entry size/);
});

it('rejects unsafe Git configuration and symlinked metadata before inspecting a checkout', async () => {
  const root = await sandbox();
  const repo = join(root, 'repo ; harmless');
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-b', 'main');
  git('config', 'filter.example.clean', 'cat');
  await expect(repoStatus(repo)).rejects.toThrow(/Git configuration/);
  git('config', '--unset', 'filter.example.clean');
  expect(await repoStatus(repo)).toMatchObject({ branch: 'main', status: '', commits: [] });
  const config = join(repo, '.git/config');
  await rename(config, join(root, 'config'));
  await symlink(join(root, 'config'), config);
  await expect(repoStatus(repo)).rejects.toThrow(/symlinks/);
  await symlink(join(repo, '.git'), join(root, '.git'));
  await expect(repoStatus(root)).rejects.toThrow(/symlinks/);
});

it('keeps malformed broker URLs out of exceptions', async () => {
  for (const url of ['mqtt://user:private@host:bad', 'mqtt://', 'mqtt://host\n', 'http://user:private@host',
    'mqtt://169.254.169.254', 'ws://[fd00:ec2::254]', 'mqtt://user:secret%0d%0a@host', 'mqtt://user:%zz@host']) {
    await expect(createApp({ API_TOKEN: 'key', MOSQUITTO_URL: url })).rejects.toThrow(/^Expected an MQTT or WebSocket broker URL$/);
  }
});

it('keeps raw failed commands, queries and credentials out of the audit and pending state', async () => {
  const file = join(await sandbox(), 'state');
  const { command, api } = await launch({ STATE_FILE: file, SWITCHYARD_AI_API_KEY: 'model-secret' });
  await command('unrecognized private-phrase', 400);
  await command('find contact for PrivateCustomer', 409);
  await command('Bearer arbitrary-value', 400);
  await api('devices/private-id/toggle', { state: 'on' }, 404);
  await command('turn on coffee plug test-token', 400);
  await api('routines', { enabled: true, cron: '0 9 * * *', actions: initialState().routines[0].actions,
    name: 'Test model-secret' }, 400);
  expect((await api('approvals')).approvals).toEqual([]);
  for (const content of [JSON.stringify(await api('audit')), await readFile(file, 'utf8'),
    await readFile(file + '.audit.jsonl', 'utf8')]) {
    expect(content).not.toMatch(/private-phrase|private-id|privatecustomer|arbitrary-value|test-token|model-secret/i);
  }
});

it('blocks pasted broker credentials before model calls even when devices are simulated', async () => {
  const { bridge, command } = await launch({
    SIMULATION_MODE: 'true', MOSQUITTO_URL: 'mqtt://user:broker%2Dcanary@broker.invalid',
    SWITCHYARD_AI_BASE_URL: 'http://ollama:11434'
  });
  const chat = vi.spyOn(bridge.ai, 'chat').mockResolvedValue({ action: 'list_devices' });
  await command('turn on porch light broker-canary', 400);
  await command('turn on porch light broker%2Dcanary', 400);
  expect(chat).not.toHaveBeenCalled();
  expect(bridge.store.state.approvals).toEqual([]);
});

it('requires approval for model-only power requests before touching live hardware', async () => {
  let calls = 0;
  const base = await listen(createServer((req, res) => {
    if (req.url === '/api/chat') {
      const content = JSON.stringify({ action: 'toggle_device', deviceId: 'porch_light', state: 'on' });
      res.end(JSON.stringify({ message: { content } }));
    } else {
      calls++;
      res.end('[]');
    }
  }));
  const file = join(await sandbox(), 'devices');
  await writeFile(file, JSON.stringify([{ id: 'porch_light', requiresApproval: false }]));
  const { command, api } = await launch({ DEVICES_FILE: file, HA_URL: base, HA_TOKEN: 'ha-token',
    SWITCHYARD_AI_BASE_URL: base });
  const pending = await command('Please illuminate the porch', 202);
  expect(calls).toBe(0);
  await api('approvals/' + pending.approval.id + '/approve', {});
  expect(calls).toBe(1);
  await command('turn on porch light');
  expect(calls).toBe(2);
});

it('bounds the in-memory audit, pending work, schedules and approval queue', async () => {
  const { bridge } = await launch();
  const store = bridge.store;
  const jobs = Array.from({ length: 65 }, () => bridge.submit('list devices'));
  await expect(jobs.at(-1)).rejects.toMatchObject({ status: 503 });
  await Promise.all(jobs.slice(0, -1));
  for (let i = 0; i < 1001; i++) await store.log('item', String(i));
  const entries = await store.audit(2000, null);
  expect(entries).toHaveLength(1000);
  expect(entries.at(-1)?.message).toBe('1');
  await bridge.submit('turn on porch light');
  await expect(store.update(draft => { draft.approvals = Array(501).fill(draft.approvals[0]); }))
    .rejects.toMatchObject({ status: 409 });
  await expect(store.update(draft => { draft.routines = Array(501).fill(draft.routines[0]); }))
    .rejects.toMatchObject({ status: 409 });
  expect(store.state.routines).toHaveLength(2);
  expect(store.state.approvals).toHaveLength(1);
});

it('coalesces MQTT overflow reports and resumes state updates when the queue drains', async () => {
  const store = await Store.open({});
  const bridge = new Bridge(store, {});
  const start = vi.spyOn(bridge.mqtt, 'start').mockResolvedValue(undefined);
  await bridge.start();
  const report = start.mock.calls[0][1];
  const jobs = Array.from({ length: 64 }, () => bridge.submit('list devices'));
  await Promise.all(Array.from({ length: 500 }, () => report('coffee_plug', 'on')));
  await Promise.all(jobs);
  expect(store.state.devices[0].state).toBe('off');
  const events = await store.audit(1000, null);
  expect(events.filter(row => row.event === 'mqtt.error')).toHaveLength(1);
  await report('coffee_plug', 'on');
  expect(store.state.devices[0].state).toBe('on');
  await bridge.close();
});
