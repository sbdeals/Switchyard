import { z } from 'zod';
import { validCron } from './cron.js';

const id = z.string().regex(/^[\w-]{1,80}$/);
const name = z.string().trim().min(1).max(100);
const topic = z.string().min(1).max(255).regex(/^[^+#\0]+$/);
export const Power = z.enum(['on', 'off']);

export const Device = z.strictObject({
  id,
  name,
  room: name,
  type: z.enum(['plug', 'light', 'coffee_maker', 'media']),
  protocol: z.enum(['mqtt', 'ha', 'plex']),
  mqttTopic: topic.optional(),
  haEntityId: z.string().regex(/^(light|switch)\.[a-z0-9_]+$/).optional(),
  requiresApproval: z.boolean(),
  state: z.enum(['on', 'off', 'unknown']),
  lastUpdated: z.iso.datetime(),
  metadata: z.object({
    statusTopic: topic.optional(),
    format: z.enum(['tasmota', 'zigbee2mqtt', 'ha']).optional()
  }).catchall(z.json())
}).refine(device => {
  if (device.type === 'media') return device.protocol === 'plex';
  if (device.protocol === 'mqtt') return device.mqttTopic && device.metadata.statusTopic && device.metadata.format;
  return device.protocol === 'ha' && device.haEntityId;
}, 'Invalid device protocol or missing MQTT topics, format or HA entity');
export type Device = z.infer<typeof Device>;

const toggle = z.strictObject({ action: z.literal('toggle_device'), deviceId: id, state: Power });
export type Toggle = z.infer<typeof toggle>;
export const RoutineSpec = z.strictObject({
  name,
  cron: z.string().trim().max(160).refine(validCron, 'Expected a valid five-field cron schedule'),
  enabled: z.boolean(),
  actions: z.array(toggle).min(1).max(32)
});
const routine = RoutineSpec.extend({
  id, revision: z.number().int().positive(), lastRun: z.iso.datetime().nullable()
});
export type Routine = z.infer<typeof routine>;

export const Schedule = RoutineSpec.extend({ routineId: id.optional() });
export const Action = z.discriminatedUnion('action', [
  toggle,
  z.strictObject({ action: z.literal('list_devices') }),
  Schedule.extend({ action: z.literal('set_routine') }),
  z.strictObject({ action: z.literal('trigger_routine'), routineId: id }),
  z.strictObject({ action: z.literal('get_plex_status') }),
  z.strictObject({ action: z.literal('query_repo_status') }),
  z.strictObject({ action: z.literal('lookup_contact'), query: name })
]);
export type Action = z.infer<typeof Action>;

const approval = z.strictObject({
  id, status: z.literal('pending_approval'), command: z.string(), action: Action, summary: z.string(),
  createdAt: z.iso.datetime(), revision: z.number().optional()
});
export type Approval = z.infer<typeof approval>;
export const State = z.strictObject({
  dispatchProfile: z.string().optional(),
  devices: z.array(Device),
  routines: z.array(routine),
  approvals: z.array(approval)
});
export type State = z.infer<typeof State>;

export function initialState(overrides: unknown = []): State {
  const common = { state: 'off', requiresApproval: false, lastUpdated: new Date().toISOString(), metadata: {} };
  const seeds = [
    { id: 'coffee_plug', name: 'Coffee Maker Plug', room: 'Kitchen', type: 'coffee_maker', protocol: 'mqtt',
      mqttTopic: 'cmnd/coffee_plug/POWER', metadata: { statusTopic: 'stat/coffee_plug/POWER', format: 'tasmota' } },
    { id: 'living_room_lamp', name: 'Living Room Lamp', room: 'Living Room', type: 'light', protocol: 'mqtt',
      mqttTopic: 'zigbee2mqtt/living_room_lamp/set', metadata: { statusTopic: 'zigbee2mqtt/living_room_lamp', format: 'zigbee2mqtt' } },
    { id: 'desk_plug', name: 'Office Desk Plug', room: 'Office', type: 'plug', protocol: 'mqtt',
      mqttTopic: 'home/desk_plug/set', metadata: { statusTopic: 'home/desk_plug/state', format: 'ha' } },
    { id: 'porch_light', name: 'Porch Light', room: 'Porch', type: 'light', protocol: 'ha',
      haEntityId: 'light.porch_light', requiresApproval: true },
    { id: 'media_server', name: 'Plex Media Server', room: 'Office', type: 'media', protocol: 'plex', state: 'on' }
  ];
  const registry = new Map<string, unknown>(seeds.map(device => [device.id, { ...common, ...device }]));
  for (const entry of z.array(z.looseObject({ id })).parse(overrides)) {
    registry.set(entry.id, Object.assign({}, common, registry.get(entry.id), entry));
  }
  const devices = Device.array().parse([...registry.values()]);
  return State.parse({
    devices, approvals: [], routines: [
      { id: 'coffee_warmup', name: '9:00 AM Coffee Warmup', cron: '0 9 * * *', enabled: false,
        actions: [{ action: 'toggle_device', deviceId: 'coffee_plug', state: 'on' }], lastRun: null, revision: 1 },
      { id: 'night_shutdown', name: '11:00 PM Night Shutdown', cron: '0 23 * * *', enabled: false,
        actions: devices.filter(device => device.type !== 'media').map(device =>
          ({ action: 'toggle_device', deviceId: device.id, state: 'off' })), lastRun: null, revision: 1 }
    ]
  });
}
