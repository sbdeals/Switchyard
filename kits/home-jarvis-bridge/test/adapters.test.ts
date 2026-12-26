import { writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { join } from 'node:path';
import { parser, generate } from 'mqtt-packet';
import { expect, it } from 'vitest';
import { launch, listen, sandbox } from './harness.js';

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

it.each(['ollama', 'openai'])('executes validated %s intents and blocks extra properties and sensitive dispatch', async mode => {
  let result: object = { action: 'toggle_device', deviceId: 'coffee_plug', state: 'on' };
  const requests: unknown[] = [];
  const base = await listen(createServer(async (req, res) => {
    requests.push({ url: req.url, body: await body(req), auth: req.headers.authorization });
    const message = { content: JSON.stringify(result) };
    res.end(JSON.stringify(mode === 'ollama' ? { message } : { choices: [{ message }] }));
  }));
  const { command, api } = await launch({
    SWITCHYARD_AI_BASE_URL: mode === 'ollama' ? base : base + '/v1',
    SWITCHYARD_AI_API_KEY: 'fixture-key', SWITCHYARD_AI_MODEL: 'local-model'
  });
  expect((await command('Brew my coffee')).result).toMatchObject({ id: 'coffee_plug', state: 'on' });
  expect(requests).toMatchObject([{
    url: mode === 'ollama' ? '/api/chat' : '/v1/chat/completions', auth: 'Bearer fixture-key',
    body: { model: 'local-model', stream: false, messages: [
      { role: 'system', content: expect.stringContaining('coffee_plug') },
      { role: 'user', content: 'Brew my coffee' }
    ] }
  }]);
  result = { action: 'toggle_device', deviceId: 'porch_light', state: 'on' };
  await command('Light up the porch', 202);
  result = { ...result, approved: true };
  await command('Light up the porch', 502);
  result = { action: 'set_routine', cron: '* * * * *', actions: [], name: 'Invalid', enabled: true };
  await command('Cannot validate', 502);
  expect((await api('approvals')).approvals).toHaveLength(1);
  expect((await api('audit')).audit.filter(entry => entry.event === 'ha.dispatch')).toHaveLength(0);
});

it('blocks a valid but conflicting immediate model action on a schedule, read or different device', async () => {
  const content = JSON.stringify({ action: 'toggle_device', deviceId: 'coffee_plug', state: 'on' });
  const base = await listen(createServer((_, res) => res.end(JSON.stringify({ message: { content } }))));
  const { command, api } = await launch({ SWITCHYARD_AI_BASE_URL: base, AI_FALLBACK: 'true' });
  for (const input of ['Turn on coffee plug at 9am', 'Check repo status', 'Turn off coffee plug', 'Turn on porch light']) {
    await command(input, 502);
  }
  expect((await api('audit')).audit.map(entry => entry.event)).not.toContain('device.dispatch');
  expect((await api('devices')).devices[0].state).toBe('off');
});

it('uses the offline parser on a model outage only when fallback is enabled', async () => {
  const base = await listen(createServer((_, res) => res.writeHead(503).end()));
  const env = { SWITCHYARD_AI_BASE_URL: base };
  const strict = await launch(env);
  await strict.command('Turn on coffee plug', 502);
  const fallback = await launch({ ...env, AI_FALLBACK: 'true' });
  await fallback.command('Turn on coffee plug');
  expect((await fallback.api('audit')).audit.find(row => row.event === 'intent.parsed')?.details)
    .toMatchObject({ source: 'fallback' });
});

it('calls Plex and Home Assistant REST APIs with distinct credentials and no HA request before approval', async () => {
  const requests: unknown[] = [];
  let failing = false;
  const base = await listen(createServer(async (req, res) => {
    if (req.url === '/status/sessions') {
      requests.push([req.method, req.url, req.headers['x-plex-token']]);
      res.end(JSON.stringify({ MediaContainer: { Metadata: [
        { title: 'Live stream', User: { title: 'Alex' }, Player: { title: 'Office', state: 'paused' } }
      ] } }));
    } else {
      requests.push([req.method, req.url, req.headers.authorization, await body(req)]);
      res.writeHead(failing ? 500 : 200).end('[]');
    }
  }));
  const { api, command } = await launch({
    HA_URL: base, HA_TOKEN: 'ha-secret', PLEX_URL: base, PLEX_TOKEN: 'plex-secret'
  });
  expect(await api('plex')).toEqual({ simulated: false,
    sessions: [{ title: 'Live stream', user: 'Alex', player: 'Office', state: 'paused' }] });
  const pending = await command('Turn on porch light', 202);
  expect(requests).toEqual([['GET', '/status/sessions', 'plex-secret']]);
  await api('approvals/' + pending.approval.id + '/approve', {});
  expect(requests[1]).toEqual(['POST', '/api/services/light/turn_on', 'Bearer ha-secret', { entity_id: 'light.porch_light' }]);
  failing = true;
  const off = await command('Turn off porch light', 202);
  await api('approvals/' + off.approval.id + '/approve', {}, 502);
  expect((await api('devices')).devices.find(d => d.id === 'porch_light')?.state).toBe('on');
  expect(JSON.stringify(await api('audit'))).not.toContain('-secret');
});

it('uses a real MQTT client over TCP with Tasmota, Zigbee2MQTT and HA wire formats', async () => {
  const topics: string[] = [];
  const publishes: unknown[] = [];
  const broker = tcpServer(socket => {
    const packets = parser();
    socket.on('data', bytes => packets.parse(bytes));
    packets.on('packet', packet => {
      if (packet.cmd === 'connect') {
        socket.write(generate({ cmd: 'connack', returnCode: 0, sessionPresent: false }));
      }
      if (packet.cmd === 'subscribe') {
        topics.push(...packet.subscriptions.map(s => s.topic));
        socket.write(generate({ cmd: 'suback', messageId: packet.messageId, granted: topics.map(() => 0) }));
        socket.write(generate({ cmd: 'publish', topic: 'zigbee2mqtt/living_room_lamp',
          payload: '{"state":"ON"}', qos: 0, dup: false, retain: false }));
      }
      if (packet.cmd === 'publish') publishes.push([packet.topic, packet.payload.toString(), packet.retain]);
    });
  });
  const url = await listen(broker, 'mqtt');
  const config = join(await sandbox(), 'devices.json');
  await writeFile(config, JSON.stringify([
    { id: 'coffee_plug', mqttTopic: 'cmnd/kitchen/POWER', metadata: { format: 'tasmota', statusTopic: 'stat/kitchen/POWER' } }
  ]));
  const { command, bridge, api } = await launch({ MOSQUITTO_URL: url, DEVICES_FILE: config });
  await expect.poll(() => bridge.devices().find(d => d.id === 'living_room_lamp')?.state).toBe('on');
  expect(topics).toEqual(['stat/kitchen/POWER', 'zigbee2mqtt/living_room_lamp', 'home/desk_plug/state']);
  expect((await api('audit')).audit.map(row => row.event)).toContain('mqtt.receive');
  await command('Turn on coffee plug');
  await command('Turn off living room lamp');
  await command('Turn on desk plug');
  await expect.poll(() => publishes).toEqual([
    ['cmnd/kitchen/POWER', 'ON', false], ['zigbee2mqtt/living_room_lamp/set', '{"state":"OFF"}', false],
    ['home/desk_plug/set', 'ON', false]
  ]);
});
