import { execFileSync } from 'node:child_process';
import { readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { lookupContact, repoStatus } from '../src/context.js';
import { launch, sandbox } from './harness.js';

it('serves the self-contained dashboard and health publicly while protecting every API route', async () => {
  const { base, api } = await launch();
  const html = await (await fetch(base)).text();
  for (const label of ['Home Jarvis Bridge', 'Pending Approvals', 'Scheduled Routines', 'Smart Devices',
    'Plex Now Playing', 'Action &amp; MQTT Audit Stream']) expect(html).toContain(label);
  expect(html).not.toMatch(/(?:href|src)="https?:/);
  for (const asset of ['/style.css', '/app.js']) expect((await fetch(base + asset)).ok).toBe(true);
  expect(await (await fetch(base + '/health')).json()).toEqual({ ok: true });
  expect(await api('status')).toMatchObject({
    ok: true, simulation: true, mqtt: 'simulated', ha: 'simulated', plex: 'simulated', aiMode: 'fallback'
  });
  for (const route of ['devices', 'routines', 'approvals', 'audit', 'plex']) {
    expect((await fetch(base + '/api/' + route)).status).toBe(401);
  }
  expect((await fetch(base + '/api/command', { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
  expect((await api('devices')).devices).toHaveLength(5);
  expect((await api('routines')).routines[0]).toMatchObject({ name: '9:00 AM Coffee Warmup', enabled: false });
  await api('command', { command: 'turn on coffee plug', approval: true }, 400);
  await api('devices/media_server/toggle', { state: 'off' }, 400);
  await api('devices/unknown/toggle', { state: 'on' }, 404);
  await api('audit?limit=0', undefined, 400);
});

it('dispatches safe commands immediately, simulates MQTT and captures intent and decisions in order', async () => {
  const { api, command } = await launch({ SIMULATION_MODE: 'true', MOSQUITTO_URL: 'mqtt://invalid' });
  expect(await command('Turn on coffee plug')).toMatchObject({
    status: 'executed', result: { id: 'coffee_plug', state: 'on' }
  });
  const { audit } = await api('audit');
  expect(audit.map(row => row.event).reverse()).toEqual([
    'mqtt.subscribe', 'command.received', 'intent.parsed', 'policy.auto_approved', 'device.dispatch', 'mqtt.publish'
  ]);
  expect(audit[0].details).toMatchObject({ simulated: true, payload: 'ON', topic: 'cmnd/coffee_plug/POWER' });
  await api('devices/living_room_lamp/toggle', { state: 'on' });
  const recent = (await api('audit?limit=1')).audit;
  expect(recent[0].details).toMatchObject({ payload: '{"state":"ON"}' });
  expect((await api('audit?limit=1&before=' + recent[0].id)).audit[0].event).toBe('device.dispatch');
  expect((await command('List devices')).result).toContainEqual(expect.objectContaining({ id: 'coffee_plug', state: 'on' }));
  expect((await command("What's playing on Plex?")).result).toEqual(await api('plex'));
});

it('holds sensitive toggles and bulk execution, handles denial and consumes simultaneous approvals once', async () => {
  const { api, command, base } = await launch();
  const pending = await command('turn on porch light', 202);
  expect(pending).toMatchObject({ status: 'pending_approval', approval: { summary: 'Porch Light → ON' } });
  expect((await api('approvals')).approvals).toEqual([pending.approval]);
  expect((await api('audit')).audit.some(row => row.event === 'ha.dispatch')).toBe(false);
  await api('approvals/' + pending.approval.id + '/deny', {});
  expect((await api('devices')).devices.find(d => d.id === 'porch_light')?.state).toBe('off');
  const retry = await api('devices/porch_light/toggle', { state: 'on' }, 202);
  const path = 'approvals/' + retry.approval.id + '/approve';
  const approve = () => fetch(base + '/api/' + path, { method: 'POST', headers: { 'X-API-Key': 'test-token' } });
  const responses = await Promise.all([approve(), approve()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 404]);
  const { audit } = await api('audit');
  expect(audit.filter(event => event.event === 'ha.dispatch')).toMatchObject([
    { details: { simulated: true, service: 'light/turn_on' } }
  ]);
  expect(audit.map(e => e.event)).toEqual(expect.arrayContaining(['approval.approved', 'approval.denied']));
  const bulk = await api('routines/night_shutdown/run', {}, 202);
  expect(bulk.approval.summary).toContain('Porch Light → OFF');
  expect((await api('devices')).devices.find(d => d.id === 'porch_light')?.state).toBe('on');
  await api('approvals/' + bulk.approval.id + '/approve', {});
  expect((await api('devices')).devices.filter(d => d.protocol !== 'plex').every(d => d.state === 'off')).toBe(true);
  expect((await api('approvals')).approvals).toEqual([]);
});

it('restores approvals, audit and minute claims across restarts, then runs the enabled coffee schedule once', async () => {
  const directory = await sandbox();
  const env = { STATE_FILE: join(directory, 'state.json') };
  const first = await launch(env);
  const scheduled = await first.command('turn on the coffee plug at 9am', 202);
  expect(scheduled.approval.action).toMatchObject({ action: 'set_routine', routineId: 'coffee_warmup', enabled: true });
  const nine = new Date(2025, 2, 12, 9, 0, 10);
  await first.bridge.tick(nine);
  expect((await first.api('devices')).devices[0].state).toBe('off');
  await first.close();
  const file = env.STATE_FILE + '.audit.jsonl';
  const original = await readFile(file, 'utf8');

  const second = await launch(env);
  expect((await second.api('approvals')).approvals).toEqual([scheduled.approval]);
  await second.api('approvals/' + scheduled.approval.id + '/approve', {});
  await second.bridge.tick(new Date(2025, 2, 12, 8, 59));
  expect((await second.api('devices')).devices[0].state).toBe('off');
  await Promise.all([second.bridge.tick(nine), second.bridge.tick(nine)]);
  expect((await second.api('devices')).devices[0].state).toBe('on');
  await second.close();

  const { api, bridge } = await launch(env);
  await bridge.tick(nine);
  const jobs = (await api('routines')).routines;
  expect(jobs).toHaveLength(2);
  expect(jobs[0]).toMatchObject({ enabled: true, lastRun: nine.toISOString() });
  expect((await api('audit')).audit.filter(e => e.event === 'mqtt.publish')).toHaveLength(1);
  const disable = await api('routines/coffee_warmup/toggle', { enabled: false }, 202);
  await api('approvals/' + disable.approval.id + '/approve', {});
  await bridge.tick(new Date(2025, 2, 13, 9, 0));
  expect((await api('audit')).audit.filter(e => e.event === 'mqtt.publish')).toHaveLength(1);
  await api('routines/coffee_warmup/run', {});
  expect((await api('audit')).audit.filter(e => e.event === 'mqtt.publish')).toHaveLength(2);
  expect((await readFile(file, 'utf8')).startsWith(original)).toBe(true);
  expect((await readdir(directory)).sort()).toEqual(['state.json', 'state.json.audit.jsonl']);
});

it('creates a new cron routine and rejects stale authorizations after a competing edit', async () => {
  const { api, command } = await launch();
  const pending = await command('turn off desk plug at 6pm', 202);
  expect((await api('routines')).routines).toHaveLength(2);
  await api('approvals/' + pending.approval.id + '/approve', {});
  const routine = (await api('routines')).routines[2];
  expect(routine).toMatchObject({ enabled: true, cron: '0 18 * * *' });
  const spec = { routineId: routine.id, name: 'Evening', enabled: true, actions: routine.actions };
  await api('routines', { ...spec, cron: '99 1 * * *' }, 400);
  const edit = await api('routines', { ...spec, cron: '1 18 * * *' }, 202);
  const stale = await api('routines', { ...spec, cron: '2 18 * * *' }, 202);
  await api('approvals/' + edit.approval.id + '/approve', {});
  await api('approvals/' + stale.approval.id + '/approve', {}, 409);
  expect((await api('routines')).routines[2].cron).toBe('1 18 * * *');
});

it('reads only configured contacts and repository context, rejects traversal, symlinks and path arguments', async () => {
  const root = await sandbox();
  const contacts = join(root, 'contacts.json');
  const contact = { name: 'Alex Moon', email: 'alex@example.org' };
  await writeFile(contacts, JSON.stringify([contact]));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-m', 'Jarvis fixture');
  const { command, api } = await launch({ REPO_CONTEXT_PATH: root, CONTACTS_FILE: contacts });
  const context = (await command('Check repo status')).result;
  expect(context).toMatchObject({ branch: 'main', status: '?? contacts.json', commits: [expect.stringContaining('Jarvis fixture')] });
  expect((await command('Find contact for Alex')).result).toEqual([contact]);
  expect((await command('Find contact for ../test')).result).toEqual([]);
  await api('command', { command: 'check repo status', path: '/' }, 400);
  await command('check repo status; echo test', 400);
  await expect(lookupContact(root + '/dir/../contacts.json', 'A')).rejects.toThrow(/Invalid context/);
  await expect(repoStatus(root + '/dir/..')).rejects.toThrow(/Invalid context/);
  await symlink(contacts, join(root, 'link.json'));
  await expect(lookupContact(join(root, 'link.json'), 'A')).rejects.toThrow(/symlinks/);
  expect(await readFile(contacts, 'utf8')).toBe(JSON.stringify([contact]));
});

it('invalidates simulated authorizations before switching to real hardware', async () => {
  const env = { STATE_FILE: join(await sandbox(), 'bridge-state.json') };
  const simulated = await launch(env);
  const pending = await simulated.command('Enable coffee warmup', 202);
  await simulated.api('approvals/' + pending.approval.id + '/approve', {});
  await simulated.command('turn on porch light', 202);
  await simulated.close();

  const live = await launch({ ...env, HA_URL: 'http://127.0.0.1:8123', HA_TOKEN: 'household' });
  expect((await live.api('approvals')).approvals).toEqual([]);
  expect((await live.api('routines')).routines.every(r => !r.enabled)).toBe(true);
  expect((await live.api('audit')).audit.map(event => event.event)).toContain('policy.reset');
  expect((await live.api('devices')).devices.find(d => d.id === 'porch_light')?.state).toBe('unknown');
});
