import { connect, type MqttClient } from 'mqtt';
import { z } from 'zod';
import { HttpError } from './http.js';
import type { Device, Toggle } from './model.js';
import type { Store } from './store.js';

type UpdateDevice = (id: string, state: Toggle['state']) => Promise<void>;

export class MqttAdapter {
  private client?: MqttClient;

  constructor(private readonly store: Store) {}

  async start(url: string | undefined, update: UpdateDevice) {
    const devices = this.store.state.devices.filter(device => device.protocol === 'mqtt');
    const topics = [...new Set(devices.map(device => device.metadata.statusTopic!))];
    if (!url) {
      await this.store.log('mqtt.subscribe', 'Simulated MQTT subscriptions', { topics, simulated: true });
      return;
    }

    // Avoid replaying stale power commands after a broker outage.
    const client = connect(url, { queueQoSZero: false, resubscribe: false, reconnectPeriod: 5000 });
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
      if (payload.length > 16_384) return;
      for (const device of devices.filter(d => d.metadata.statusTopic === topic)) {
        let value = payload.toString().trim();
        if (device.metadata.format === 'zigbee2mqtt') {
          try { value = String(JSON.parse(value).state); } catch { continue; }
        }
        const state = value.toLowerCase();
        if (state === 'on' || state === 'off') {
          void update(device.id, state).catch(() => report('MQTT status update failed'));
        }
      }
    });
  }

  get status() {
    return this.client ? this.client.connected ? 'connected' : 'disconnected' : 'simulated';
  }

  async publish(device: Device, state: Toggle['state']) {
    const power = state.toUpperCase();
    const topic = device.mqttTopic!;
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
  const endpoint = new URL(url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.search || endpoint.hash ||
    endpoint.username || endpoint.password) throw new Error('Invalid REST adapter URL');
  return { url: endpoint.href.replace(/\/$/, ''), token };
}
type Endpoint = ReturnType<typeof restEndpoint>;

async function request(url: string, options: RequestInit, service: string) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000), redirect: 'error' })
    .catch(() => { throw new HttpError(502, service + ' is unavailable'); });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(502, service + ' returned HTTP ' + response.status);
  }
  return response;
}

export class HomeAssistant {
  constructor(private readonly endpoint: Endpoint, private readonly store: Store) {}

  get simulated() { return !this.endpoint; }

  async toggle(device: Device, state: Toggle['state']) {
    const entity = device.haEntityId!;
    const service = entity.split('.')[0] + '/turn_' + state;
    if (this.endpoint) {
      const result = await request(this.endpoint.url + '/api/services/' + service, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.endpoint.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: entity })
      }, 'Home Assistant');
      await result.body?.cancel();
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
    const response = await request(this.endpoint.url + '/status/sessions', {
      headers: { 'X-Plex-Token': this.endpoint.token, Accept: 'application/json' }
    }, 'Plex');
    const data = sessions.safeParse(await response.json().catch(() => null));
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
