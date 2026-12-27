import { describe, expect, it } from 'vitest';
import { parseCommand, policy } from '../src/commands.js';
import { parseCron, validCron } from '../src/cron.js';
import { Action, initialState } from '../src/model.js';

describe('offline intent parser', () => {
  const state = initialState();
  it.each([
    ['Turn on the coffee plug', { action: 'toggle_device', deviceId: 'coffee_plug', state: 'on' }],
    ['Turn the desk plug off', { action: 'toggle_device', deviceId: 'desk_plug', state: 'off' }],
    ['Schedule coffee plug at 9am', { action: 'set_routine', routineId: 'coffee_warmup', enabled: true }],
    ['Turn on desk plug at 12:30 pm', { action: 'set_routine', cron: '30 12 * * *' }],
    ['Turn off porch light at 12am', { action: 'set_routine', cron: '0 0 * * *' }],
    ['Enable coffee warmup', { action: 'set_routine', routineId: 'coffee_warmup', enabled: true }],
    ['Run night shutdown', { action: 'trigger_routine', routineId: 'night_shutdown' }],
    ['Turn off all devices', { action: 'trigger_routine', routineId: 'night_shutdown' }],
    ['List devices', { action: 'list_devices' }],
    ["What’s playing on Plex?", { action: 'get_plex_status' }],
    ['Check repo status', { action: 'query_repo_status' }],
    ['Find contact for Alex', { action: 'lookup_contact', query: 'alex' }]
  ])('validates %s as a strict tool action', (input, result) => {
    expect(Action.parse(parseCommand(input, state))).toMatchObject(result);
  });

  it.each(['turn on coffee plug at 30pm', 'turn on coffee plug at ', 'reboot the server', 'turn on plug',
    'schedule coffee plug at 9am and turn on desk plug', 'do not turn on coffee plug'])('rejects %s', input => {
    expect(() => parseCommand(input, state)).toThrow();
  });

  it('does not accept approvals, arbitrary methods or extra arguments from the model', () => {
    const toggle = { action: 'toggle_device', deviceId: 'porch_light', state: 'on' };
    for (const candidate of [{ ...toggle, approved: true }, { ...toggle, state: true },
      { action: 'run_script', script: 'poweroff' }, { action: 'lookup_contact', query: 'A', path: '/' },
      { action: 'set_routine', name: 'unsafe', cron: '* * * * *', enabled: true, actions: [{ action: 'list_devices' }] }
    ]) expect(Action.safeParse(candidate).success).toBe(false);
    expect(policy(Action.parse(toggle), state).required).toBe(true);
    expect(() => policy(Action.parse({ ...toggle, deviceId: 'media_server' }), state)).toThrow(/read-only/);
  });
});

describe('cron', () => {
  const sunday = new Date(2025, 0, 5, 9, 0);
  it('handles names, ranges, lists, Sunday aliases, steps and restricted day OR semantics', () => {
    for (const spec of ['0 9 * * *', '*/15 7-11/2 * JAN 0', '0,15,30 8-10 * 1,4,6 7',
      '0 9 17 * SUN', '0 9 5 * MON-FRI', '0 9 * jan-mar SUN,TUE']) {
      expect(parseCron(spec)(sunday)).toBe(true);
    }
    expect(parseCron('0 9 * * MON-FRI')(sunday)).toBe(false);
    expect(parseCron('0 9 6 * *')(sunday)).toBe(false);
    expect(parseCron('15/15 9 * * *')(sunday)).toBe(false);
    expect(parseCron('*/15 * * * *')(new Date(2025, 0, 5, 9, 30))).toBe(true);
  });
  it.each(['* * *', '0 9 * * * *', '*/0 * * * *', '60 9 * * *', '0 24 * * *', '0 9 * 13 *',
    '0 9 * * 8', '0 9 * * 5-2', '0 9 * * mon-', '0, 9 * * *', '0 9 * nope *'])('rejects %s', spec => {
    expect(validCron(spec)).toBe(false);
  });
});
