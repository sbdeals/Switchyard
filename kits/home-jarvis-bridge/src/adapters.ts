import { connect, type MqttClient } from 'mqtt';
import { z } from 'zod';
import { HttpError, parseJSON } from './http.js';
import { MqttTopic, Power, type Device, type Toggle } from './model.js';
import { destination, headerToken, parseReply, requestJSON } from './network.js';
import type { Store } from './store.js';

type UpdateDevice = (id: string, state: Toggle['state']) => Promise<void>;

export function readPowerReport(payload: Buffer, format: Device['metadata']['format']): Toggle['state'] | undefined {
  if (payload.length > 16_384) return;
  let value: string;
  if (format === 'zigbee2mqtt') {
    try {
      const report = parseJSON(payload) as { state?: unknown } | null;
      if (typeof report?.state !== 'string') return;
      value = report.state;
    } catch { return; }
  } else value = payload.toString().trim();
  const state = value.toLowerCase();
  if (state === 'on' || state === 'off') return state;
}

export class MqttAdapter {
  private client?: MqttClient;

  constructor(private readonly store: Store) {}

  async start(url: string | undefined, update: UpdateDevice) {
    const devices = this.store.state.devices.filter(device => device.protocol === 'mqtt');
    const topics = [...new Set(devices.map(device => MqttTopic.parse(device.metadata.statusTopic)))];
    if (!url) {
      await this.store.log('mqtt.subscribe', 'Simulated MQTT subscriptions', { topics, simulated: true });
      return;
    }

    // Avoid replaying stale power commands after a broker outage.
    let client: MqttClient;
    try {
      client = connect(url, { queueQoSZero: false, resubscribe: false, reconnectPeriod: 5000 });
    } catch {
      throw new Error('Invalid MQTT broker configuration');
    }
    this.client = client;
    const report = (message: string) => this.store.log('mqtt.error', message).catch(() => console.error(message));
    client.on('error', () => void report('MQTT connection failed'));
    client.on('connect', () => {
      if (!topics.length) return;
      void client.subscribeAsync(topics).then(grants => {
        if (grants.some(grant => grant.qos === 128)) return report('MQTT subscription refused');
        return this.store.log('mqtt.subscribe', 'Subscribed to MQTT device states', { topics, simulated: false });
      }).catch(() => report('MQTT subscription failed'));
    });
    client.on('message', (topic, payload) => {
      for (const device of devices.filter(d => d.metadata.statusTopic === topic)) {
        const state = readPowerReport(payload, device.metadata.format);
        if (state) void update(device.id, state).catch(() => report('MQTT status update failed'));
      }
    });
  }

  get status() {
    return this.client ? this.client.connected ? 'connected' : 'disconnected' : 'simulated';
  }

  async publish(device: Device, state: Toggle['state']) {
    const power = Power.parse(state).toUpperCase();
    const topic = MqttTopic.parse(device.mqttTopic);
    const payload = device.metadata.format === 'zigbee2mqtt' ? JSON.stringify({ state: power }) : power;
    if (this.client) {
      if (!this.client.connected) throw new HttpError(503, 'MQTT is disconnected');
      await this.client.publishAsync(topic, payload, { qos: 0, retain: false })
        .catch(() => { throw new HttpError(502, 'MQTT publish failed'); });
    }
    await this.store.log('mqtt.publish', (this.client ? 'MQTT' : 'Simulated MQTT') + ' · ' + topic + ' → ' + payload,
      { topic, payload, simulated: !this.client, deviceId: device.id });
  }

  async close() {
    await this.client?.endAsync(true);
  }
}

export function restEndpoint(url: string | undefined, token: string | undefined) {
  if (!url && !token) return undefined;
  if (!url || !token) throw new Error('Configure both URL and token for each REST adapter');
  const endpoint = destination(url, false);
  if (endpoint.href.includes('?')) throw new Error('Invalid REST adapter URL');
  return { url: endpoint.href.replace(/\/$/, ''), token: headerToken(token) };
}
type Endpoint = ReturnType<typeof restEndpoint>;

export class HomeAssistant {
  constructor(private readonly endpoint: Endpoint, private readonly store: Store) {}

  get simulated() { return !this.endpoint; }

  async toggle(device: Device, state: Toggle['state']) {
    const entity = device.haEntityId!;
    const service = entity.split('.')[0] + '/turn_' + state;
    if (this.endpoint) {
      const url = new URL(this.endpoint.url + '/api/services/' + service);
      await requestJSON(url, JSON.stringify({ entity_id: entity }),
        { Authorization: 'Bearer ' + this.endpoint.token }, false, 5000)
        .catch(() => { throw new HttpError(502, 'Home Assistant is unavailable'); });
    }
    await this.store.log('ha.dispatch', (this.simulated ? 'Simulated HA' : 'HA') + ' · ' + entity + ' → ' + state,
      { service, entity, simulated: this.simulated, deviceId: device.id });
  }
}

const sessions = z.object({
  MediaContainer: z.object({
    Metadata: z.array(z.object({
      title: z.string(),
      User: z.object({ title: z.string().optional() }).optional(),
      Player: z.object({ title: z.string().optional(), state: z.string().optional() }).optional()
    })).default([])
  })
});

export class Plex {
  constructor(private readonly endpoint: Endpoint) {}

  get simulated() { return !this.endpoint; }

  async status() {
    if (!this.endpoint) return {
      simulated: true,
      sessions: [{ title: 'Midnight Jazz', user: 'Home', player: 'Living Room', state: 'playing' }]
    };
    const { url, token } = this.endpoint;
    const response = await requestJSON(new URL(url + '/status/sessions'), undefined,
      { 'X-Plex-Token': token, Accept: 'application/json' }, false, 5000)
      .then(body => parseReply(body, token))
      .catch(() => { throw new HttpError(502, 'Plex is unavailable'); });
    const data = sessions.safeParse(response);
    if (!data.success) throw new HttpError(502, 'Invalid Plex response');
    return {
      simulated: false,
      sessions: data.data.MediaContainer.Metadata.map(item => ({
        title: item.title, user: item.User?.title ?? 'Unknown', player: item.Player?.title ?? 'Unknown',
        state: item.Player?.state ?? 'unknown'
      }))
    };
  }
}
