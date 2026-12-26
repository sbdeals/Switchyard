import { createHash, randomUUID } from 'node:crypto';
import { HomeAssistant, MqttAdapter, Plex, restEndpoint } from './adapters.js';
import { createAI } from './ai.js';
import { byId, interpret, policy } from './commands.js';
import { lookupContact, repoStatus } from './context.js';
import { parseCron } from './cron.js';
import { HttpError } from './http.js';
import { Action, type Approval, type Routine, type State, type Toggle } from './model.js';
import { destination } from './network.js';
import { Store } from './store.js';

const maxQueued = 64;

function brokerURL(value: string) {
  try {
    const url = new URL(value);
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (/^(?:mqtts?|wss?):$/.test(url.protocol) && url.hostname &&
        !/[\s\\#\p{Cc}]/u.test(value) && !username.includes(':') && !/\p{Cc}/u.test(username + password)) {
      // Check the literal host separately. MQTT permits URL credentials.
      destination('https://' + url.host, false);
      return { url, username, password };
    }
  } catch { /* URL errors include the full input, including broker credentials. */ }
  throw new Error('Expected an MQTT or WebSocket broker URL');
}

export class Bridge {
  readonly mqtt: MqttAdapter;
  readonly ha: HomeAssistant;
  readonly plex: Plex;
  readonly ai;
  private readonly mqttUrl?: string;
  private readonly dispatchProfile: string;
  private pending = Promise.resolve();
  private queued = 0;
  private readonly secrets: string[];

  constructor(readonly store: Store, private readonly env: NodeJS.ProcessEnv) {
    if (env.SIMULATION_MODE && !['true', 'false'].includes(env.SIMULATION_MODE)) {
      throw new Error('SIMULATION_MODE must be true or false');
    }
    const simulate = env.SIMULATION_MODE === 'true';
    const ha = simulate ? undefined : restEndpoint(env.HA_URL, env.HA_TOKEN);
    const broker = !simulate && env.MOSQUITTO_URL ? brokerURL(env.MOSQUITTO_URL) : undefined;
    this.mqttUrl = broker?.url.href;
    this.secrets = [env.API_TOKEN, env.HA_TOKEN, env.PLEX_TOKEN, env.SWITCHYARD_AI_API_KEY,
      env.MOSQUITTO_URL, broker?.url.password, broker?.password, broker?.username]
      .filter((value): value is string => !!value);
    if (broker) broker.url.password = '';
    const targets = [broker?.url.href, ha?.url, Intl.DateTimeFormat().resolvedOptions().timeZone];
    this.dispatchProfile = createHash('sha256').update(JSON.stringify(targets)).digest('hex');
    this.mqtt = new MqttAdapter(store);
    this.ha = new HomeAssistant(ha, store);
    this.plex = new Plex(simulate ? undefined : restEndpoint(env.PLEX_URL, env.PLEX_TOKEN));
    this.ai = createAI(env);
  }

  async start() {
    // An authorization granted in simulation must never carry over to hardware.
    if (this.store.state.dispatchProfile !== this.dispatchProfile) {
      if (this.store.state.dispatchProfile) {
        await this.store.log('policy.reset', 'Destinations or time zone changed. Disabled schedules and cleared approvals.');
      }
      await this.store.update(draft => {
        draft.dispatchProfile = this.dispatchProfile;
        draft.approvals = [];
        for (const routine of draft.routines) routine.enabled = false;
        for (const device of draft.devices) {
          if (device.protocol === 'plex') continue;
          const live = device.protocol === 'mqtt' ? !!this.mqttUrl : !this.ha.simulated;
          device.state = live ? 'unknown' : 'off';
          device.lastUpdated = new Date().toISOString();
        }
      });
    }
    let overloaded = false;
    await this.mqtt.start(this.mqttUrl, async (id, state) => {
      // A burst of dropped reports must not create a second, unbounded queue
      // of per-message error writes in the MQTT adapter.
      if (this.queued >= maxQueued) {
        if (overloaded) return;
        overloaded = true;
        return this.store.log('mqtt.error', 'Bridge is busy. Dropping MQTT status reports.');
      }
      overloaded = false;
      return this.serialize(async () => {
        await this.store.log('mqtt.receive', 'MQTT status · ' + id + ' → ' + state, { deviceId: id, state });
        await this.recordPower(id, state);
      });
    });
  }

  async close() {
    await this.pending;
    await this.mqtt.close();
  }

  // Serialize decisions, state commits and hardware dispatches. Two requests
  // racing to approve the same entry must never publish the command twice.
  private serialize<T>(job: () => Promise<T>): Promise<T> {
    if (this.queued >= maxQueued) return Promise.reject(new HttpError(503, 'Bridge is busy'));
    this.queued++;
    const result = this.pending.then(job).finally(() => { this.queued--; });
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  devices() {
    return this.store.state.devices.map(device => {
      const simulated = device.protocol === 'mqtt' ? this.mqtt.status === 'simulated'
        : device.protocol === 'ha' ? this.ha.simulated : this.plex.simulated;
      return { ...device, simulated };
    });
  }

  private checkText(text: string) {
    // Avoid forwarding pasted credentials to the model or saving them in an approval.
    const credential = /\b(?:bearer|basic)\s+\S+|(?:api[_-]?key|password|token|secret)\s*[:=]\s*\S+|\b\w+:\/\/[^\s/?#]+@/i;
    if (credential.test(text) || this.secrets.some(value =>
      (value.length >= 8 || value.length === text.length) && text.includes(value))) {
      throw new HttpError(400, 'Do not include credentials in commands');
    }
  }

  submit(command: string, direct?: (state: State) => Action) {
    return this.serialize(async () => {
      const state = this.store.state;
      await this.store.log('command.received', 'Command received');
      try {
        this.checkText(command);
        const intent = direct
          ? { action: Action.parse(direct(state)), source: 'dashboard' }
          : await interpret(command, state, this.ai);
        const { action, source } = intent;
        if (action.action === 'set_routine') this.checkText(action.name);
        const decision = policy(action, state);
        // Keep free-form requests and private contact searches out of the audit.
        const recorded = action.action === 'lookup_contact' ? { action: action.action } : action;
        await this.store.log('intent.parsed', 'Parsed ' + action.action, { action: recorded, source });
        const live = !!this.mqttUrl || !this.ha.simulated;
        if (!decision.required && !(live && 'confirm' in intent && intent.confirm)) {
          await this.store.log('policy.auto_approved', 'Auto-approved · ' + decision.summary, { action: recorded });
          return await this.execute(action);
        }
        const approval: Approval = {
          id: randomUUID(), status: 'pending_approval', command, action, summary: decision.summary,
          revision: decision.revision, createdAt: new Date().toISOString()
        };
        await this.store.log('policy.approval_required', 'Approval required · ' + approval.summary, { id: approval.id });
        await this.store.update(draft => draft.approvals.push(approval));
        return { status: 'pending_approval', message: 'Approval required · ' + approval.summary, approval };
      } catch (error) {
        await this.store.log('command.failed', 'Could not complete command');
        throw error;
      }
    });
  }

  decide(id: string, approve: boolean) {
    return this.serialize(async () => {
      const state = this.store.state;
      const item = state.approvals.find(entry => entry.id === id);
      if (!item) throw new HttpError(404, 'Approval is no longer pending');
      const verdict = approve ? 'approved' : 'denied';
      await this.store.log('approval.' + verdict, 'Action ' + verdict + ' · ' + item.summary, { id, action: item.action });
      // Consume before any side effects, even if a subsequent dispatch fails.
      await this.store.update(draft => { draft.approvals = draft.approvals.filter(entry => entry.id !== id); });
      if (!approve) return { status: 'denied', message: 'Denied · ' + item.summary };
      try {
        const current = policy(item.action, state);
        if (current.revision !== item.revision || current.summary !== item.summary) {
          throw new HttpError(409, 'Routine changed since approval was requested. Submit a new command.');
        }
        return await this.execute(item.action);
      } catch (error) {
        await this.store.log('approval.failed', 'Approved action failed · ' + item.summary, { id });
        throw error;
      }
    });
  }

  private async execute(action: Action): Promise<{ status: string; message: string; result: unknown }> {
    const done = (message: string, result: unknown) => ({ status: 'executed', message, result });
    switch (action.action) {
      case 'toggle_device': {
        const device = await this.toggle(action);
        return done(device.name + ' → ' + device.state.toUpperCase(), device);
      }
      case 'list_devices': {
        const devices = this.devices();
        return done(devices.map(d => d.name + ' ' + d.state).join(' · '), devices);
      }
      case 'set_routine': {
        const { action: _, routineId, ...spec } = action;
        const prior = routineId ? byId(this.store.state.routines, routineId) : undefined;
        const routine = { ...spec, id: routineId ?? randomUUID(), revision: (prior?.revision ?? 0) + 1,
          lastRun: prior?.lastRun ?? null };
        await this.store.update(draft => {
          if (prior) Object.assign(byId(draft.routines, prior.id), routine);
          else draft.routines.push(routine);
        });
        const message = routine.name + (routine.enabled ? ' enabled' : ' disabled');
        await this.store.log('routine.saved', message, { routine });
        return done(message, routine);
      }
      case 'trigger_routine': {
        const routine = byId(this.store.state.routines, action.routineId);
        await this.run(routine, new Date(), 'manual');
        return done('Ran ' + routine.name, byId(this.store.state.routines, routine.id));
      }
      case 'get_plex_status': {
        const plex = await this.plex.status();
        return done(plex.sessions.map(s => s.title + ' on ' + s.player).join(', ') || 'No active sessions', plex);
      }
      case 'query_repo_status': {
        const repo = await repoStatus(this.env.REPO_CONTEXT_PATH);
        return done([repo.branch, repo.status || 'Clean working tree', ...repo.commits].join('\n'), repo);
      }
      case 'lookup_contact': {
        const contacts = await lookupContact(this.env.CONTACTS_FILE, action.query);
        return done(contacts.map(entry => [entry.name, entry.email, entry.phone].filter(Boolean).join(' · '))
          .join('\n') || 'No matching contacts', contacts);
      }
    }
  }

  private async recordPower(id: string, power: Toggle['state']) {
    await this.store.update(draft => {
      const item = byId(draft.devices, id);
      item.state = power;
      item.lastUpdated = new Date().toISOString();
    });
  }

  private async toggle(action: Toggle) {
    const device = byId(this.store.state.devices, action.deviceId);
    await this.store.log('device.dispatch', 'Dispatching · ' + device.name + ' → ' + action.state, { action });
    if (device.protocol === 'mqtt') await this.mqtt.publish(device, action.state);
    else if (device.protocol === 'ha') await this.ha.toggle(device, action.state);
    else throw new HttpError(400, 'Plex is read-only');
    await this.recordPower(device.id, action.state);
    return byId(this.store.state.devices, device.id);
  }

  private async run(routine: Routine, now: Date, source: 'manual' | 'scheduler') {
    // Claim the minute before dispatch. A failed or interrupted action must
    // not automatically repeat on the next tick or after a restart.
    await this.store.update(draft => { byId(draft.routines, routine.id).lastRun = now.toISOString(); });
    await this.store.log('routine.run', 'Running ' + routine.name, { id: routine.id, source });
    const failures: string[] = [];
    for (const action of routine.actions) {
      try {
        await this.toggle(action);
      } catch {
        failures.push(action.deviceId);
      }
    }
    if (failures.length) {
      await this.store.log('routine.failed', 'Failed devices · ' + failures.join(', '), { id: routine.id });
      throw new HttpError(502, 'Could not dispatch to ' + failures.join(', '));
    }
    await this.store.log('routine.complete', 'Finished ' + routine.name);
  }

  tick(now = new Date()) {
    return this.serialize(async () => {
      for (const routine of this.store.state.routines) {
        if (!routine.enabled || !parseCron(routine.cron)(now)) continue;
        if (routine.lastRun && Math.floor(Date.parse(routine.lastRun) / 60000) === Math.floor(now.getTime() / 60000)) continue;
        try {
          await this.run(routine, now, 'scheduler');
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
    });
  }
}
