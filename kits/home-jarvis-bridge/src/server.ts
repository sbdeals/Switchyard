import { z } from 'zod';
import { Bridge } from './bridge.js';
import { byId, setEnabled } from './commands.js';
import { createHttpServer, jsonRoute, resolveToken, type Context } from './http.js';
import { Power, Schedule } from './model.js';
import { Store } from './store.js';

export async function createApp(env: NodeJS.ProcessEnv) {
  const token = resolveToken(env);
  const bridge = new Bridge(await Store.open(env), env);
  const { store, mqtt, ha, plex } = bridge;
  await bridge.start();

  async function respond(ctx: Context, operation: ReturnType<Bridge['submit']>) {
    const result = await operation;
    if (result.status === 'pending_approval') ctx.res.statusCode = 202;
    return result;
  }

  const server = createHttpServer({
    token,
    health: () => {},
    routes: {
      'GET /api/status': () => ({
        ok: true, aiMode: bridge.ai.mode, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        simulation: mqtt.status === 'simulated' && ha.simulated && plex.simulated,
        mqtt: mqtt.status, ha: ha.simulated ? 'simulated' : 'live', plex: plex.simulated ? 'simulated' : 'live'
      }),
      'GET /api/devices': () => ({ devices: bridge.devices() }),
      'GET /api/routines': () => ({ routines: store.state.routines }),
      'GET /api/approvals': () => ({ approvals: store.state.approvals }),
      'GET /api/plex': () => plex.status(),
      'GET /api/audit': async ({ query }) => {
        const limit = z.coerce.number().int().min(1).max(500).parse(query.get('limit') ?? 100);
        return { audit: await store.audit(limit, query.get('before')) };
      },
      'POST /api/command': jsonRoute(8192, ctx => {
        const { command } = z.strictObject({ command: z.string().trim().min(1).max(1000) }).parse(ctx.body);
        return respond(ctx, bridge.submit(command));
      }),
      'POST /api/devices/:id/toggle': jsonRoute(2048, ctx => {
        const { state } = z.strictObject({ state: Power }).parse(ctx.body);
        const deviceId = ctx.params.id;
        return respond(ctx, bridge.submit('Set ' + deviceId + ' ' + state,
          () => ({ action: 'toggle_device', deviceId, state })));
      }),
      'POST /api/routines': jsonRoute(16384, ctx => {
        const spec = Schedule.parse(ctx.body);
        return respond(ctx, bridge.submit('Set routine ' + spec.name, () => ({ action: 'set_routine', ...spec })));
      }),
      'POST /api/routines/:id/toggle': jsonRoute(2048, ctx => {
        const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(ctx.body);
        const id = ctx.params.id;
        return respond(ctx, bridge.submit((enabled ? 'Enable ' : 'Disable ') + id,
          state => setEnabled(byId(state.routines, id), enabled)));
      }),
      'POST /api/routines/:id/run': ctx => {
        const routineId = ctx.params.id;
        return respond(ctx, bridge.submit('Run ' + routineId, () => ({ action: 'trigger_routine', routineId })));
      },
      'POST /api/approvals/:id/approve': ({ params }) => bridge.decide(params.id, true),
      'POST /api/approvals/:id/deny': ({ params }) => bridge.decide(params.id, false)
    }
  });

  let ticking = false;
  const timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      await bridge.tick();
    } catch {
      console.error('Routine scheduler failed. Check state and audit storage.');
    } finally {
      ticking = false;
    }
  }, 10000);
  timer.unref();

  async function close() {
    clearInterval(timer);
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await bridge.close();
  }

  return { server, bridge, close };
}
