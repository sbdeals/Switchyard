import type { createAI } from './ai.js';
import { HttpError } from './http.js';
import { Action, type Device, type Routine, type State } from './model.js';

export function byId<T extends { id: string }>(items: T[], id: string): T {
  const item = items.find(entry => entry.id === id);
  if (!item) throw new HttpError(404, 'Unknown device or routine');
  return item;
}

function resolveName<T extends { id: string; name: string }>(items: T[], text: string): T {
  const name = text.replace(/^the /, '').replaceAll('_', ' ');
  const matches = items.filter(item => {
    const full = item.name.toLowerCase();
    return [item.id.replaceAll('_', ' '), full, full.replace(/^\d+:\d+ (am|pm) /, ''),
      full.replace(/ plug$/, '')].includes(name);
  });
  if (matches.length !== 1) throw new HttpError(400, 'Provide an exact device or routine name');
  return matches[0];
}

export function setEnabled(routine: Routine, enabled: boolean): Action {
  const { id, name, cron, actions } = routine;
  return { action: 'set_routine', routineId: id, name, cron, actions, enabled };
}

function parseTime(value: string) {
  const match = /^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/.exec(value);
  if (!match || +match[1] > 23 || (match[3] && (+match[1] < 1 || +match[1] > 12))) {
    throw new HttpError(400, 'Use a time such as 9am or 21:30');
  }
  const hours = match[3] ? +match[1] % 12 + (match[3] === 'pm' ? 12 : 0) : +match[1];
  const minutes = Number(match[2] ?? 0);
  return minutes + ' ' + hours + ' * * *';
}

export function parseCommand(input: string, state: State): Action {
  const command = input.toLowerCase().trim().replace(/^please\s+/, '').replace(/[.?!]+$/, '').replace(/\s+/g, ' ');
  if (/^(list|show) (my |all |the )?(smart )?devices$/.test(command)) return { action: 'list_devices' };
  if (/^(plex( status)?|(?:what['’]s|what is|show) (?:now )?playing on plex|check plex status)$/.test(command)) {
    return { action: 'get_plex_status' };
  }
  if (/^(?:(?:check|show) )?(?:the )?(?:repo|repository|git) status$/.test(command)) {
    return { action: 'query_repo_status' };
  }
  const contact = /^(?:find|lookup|look up) (?:a )?contact (?:for )?(.+)$/.exec(command);
  if (contact) return { action: 'lookup_contact', query: contact[1] };
  if (/^(?:turn|switch) off (?:all|all devices|everything)$/.test(command) || command === 'night shutdown') {
    return { action: 'trigger_routine', routineId: 'night_shutdown' };
  }
  const routine = /^(run|trigger|enable|disable) (?:routine )?(.+?)(?: now)?$/.exec(command);
  if (routine) {
    const selected = resolveName(state.routines, routine[2]);
    if (['enable', 'disable'].includes(routine[1])) return setEnabled(selected, routine[1] === 'enable');
    return { action: 'trigger_routine', routineId: selected.id };
  }
  const [phrase, time, ...extra] = command.split(' at ');
  const normal = /^(?:turn|switch) (on|off) (.+)$/.exec(phrase);
  const reversed = /^(?:(?:turn|switch) )?(.+) (on|off)$/.exec(phrase);
  const schedule = /^schedule (.+)$/.exec(phrase);
  const target = normal?.[2] ?? reversed?.[1] ?? (time && schedule?.[1]);
  if (!target || extra.length) throw new HttpError(400, 'Unrecognized command');
  const device = resolveName(state.devices, target);
  const power = (normal?.[1] ?? reversed?.[2]) === 'off' ? 'off' : 'on';
  const toggle = { action: 'toggle_device', deviceId: device.id, state: power } as const;
  if (time === undefined) return toggle;
  const cron = parseTime(time);
  const existing = state.routines.find(r => r.cron === cron && r.actions.length === 1 &&
    r.actions[0].deviceId === device.id && r.actions[0].state === power);
  if (existing) return setEnabled(existing, true);
  return { action: 'set_routine', enabled: true, actions: [toggle], cron,
    name: (device.name + ' ' + power + ' at ' + time).slice(0, 100) };
}

// A syntactically valid model response can still turn a read or a future
// schedule into an immediate power command. Check known phrases independently.
function needsConfirmation(command: string, state: State, proposed: Action) {
  if (proposed.action !== 'toggle_device' && proposed.action !== 'trigger_routine') return false;
  let expected: Action;
  try {
    expected = parseCommand(command, state);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    // A model-only interpretation must be confirmed before operating hardware.
    return true;
  }
  if (expected.action === 'toggle_device' && proposed.action === 'toggle_device' &&
      expected.deviceId === proposed.deviceId && expected.state === proposed.state) return false;
  if (expected.action === 'trigger_routine' && proposed.action === 'trigger_routine' &&
      expected.routineId === proposed.routineId) return false;
  throw new HttpError(502, 'Model proposed a conflicting device action. No action taken.');
}

export async function interpret(command: string, state: State, ai: ReturnType<typeof createAI>) {
  if (ai.mode !== 'fallback') {
    const catalog = {
      devices: state.devices.map(({ id, name }) => ({ id, name })),
      routines: state.routines.map(({ id, name, cron, actions }) => ({ id, name, cron, actions }))
    };
    const system = [
      'Translate one household request into a JSON object matching the schema below.',
      'Use exact device and routine IDs. Use set_routine for any timed request, enabled true unless disabling.',
      'Use five-field local cron. Return {} for unknown or ambiguous requests.',
      JSON.stringify({ catalog, schema: Action.toJSONSchema() })
    ].join('\n');
    let response: unknown;
    try {
      response = await ai.chat(system, command);
    } catch {
      if (!ai.allowFallback) throw new HttpError(502, 'Local model unavailable or returned invalid JSON');
      return { action: Action.parse(parseCommand(command, state)), source: 'fallback' };
    }
    const parsed = Action.safeParse(response);
    if (!parsed.success) throw new HttpError(502, 'Model did not return a valid tool action');
    return { action: parsed.data, source: ai.mode, confirm: needsConfirmation(command, state, parsed.data) };
  }
  return { action: Action.parse(parseCommand(command, state)), source: 'fallback' };
}

function control(devices: Device[], action: { deviceId: string; state: string }) {
  const device = byId(devices, action.deviceId);
  if (device.protocol === 'plex') throw new HttpError(400, 'Plex is read-only');
  return { sensitive: device.requiresApproval, description: device.name + ' → ' + action.state.toUpperCase() };
}

/** Validate all targets and compute risk independently of the language model. */
export function policy(action: Action, state: State) {
  switch (action.action) {
    case 'toggle_device': {
      const target = control(state.devices, action);
      return { required: target.sensitive, summary: target.description };
    }
    case 'set_routine':
    case 'trigger_routine': {
      const previous = action.routineId ? byId(state.routines, action.routineId) : undefined;
      const changes = action.action === 'set_routine';
      const routine = changes ? action : previous!;
      const targets = routine.actions.map(item => control(state.devices, item));
      const verb = changes ? (action.enabled ? 'Enable ' : 'Disable ') : 'Run ';
      const timing = changes ? ' (' + routine.cron + ')' : '';
      return {
        required: changes || action.routineId === 'night_shutdown' || targets.length > 1 || targets.some(item => item.sensitive),
        summary: verb + routine.name + timing + ' · ' + targets.map(item => item.description).join(', '),
        revision: previous?.revision
      };
    }
    default:
      return { required: false, summary: action.action };
  }
}
