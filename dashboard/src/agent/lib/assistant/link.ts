/**
 * The live line to the assistant's engine (Hermes' own gateway, the one its
 * desktop app uses). It finds its way back after a lost connection or a
 * restart, and hands on every event exactly once and in order.
 */

export interface EngineEvent {
  type: string;
  session_id: string;
  payload: Record<string, unknown>;
  seq?: number;
  replay_epoch?: string;
  /** Number of the turn. Stopping has to name it. */
  execution_generation?: number;
  /** The engine's name for what it is answering. */
  admission_id?: string;
  /** On "snapshot": a part of the running answer is missing, because it was said longer ago than the engine remembers. */
  missed?: boolean;
}

export interface PendingTurn {
  admission_id: string;
  /** "queued", "started", or "unknown": it ran when the engine crashed. */
  status: string;
  execution_generation: number | null;
  /** The name under which it was sent. */
  input_id?: string;
  /** Nobody sent it: one of its helpers or programs came back. */
  automation?: boolean;
}

/** One line of the engine's own notes. */
export interface Note {
  role: string;
  content?: unknown;
  text?: string;
  /** Null: said by the owner or to them. "hidden": we said it, not the owner. */
  display_kind?: string | null;
  display_metadata?: Record<string, unknown> | null;
  /** In seconds. */
  timestamp?: number;
}

export interface Snapshot {
  running: boolean;
  messages: Note[];
  pending: PendingTurn[];
  execution_generation: number;
  replay_epoch: string;
  last_sequence: number;
}

/** What the engine itself answered, for example that a conversation is gone. */
export class EngineError extends Error {
  override name = "EngineError";
  constructor(message: string, readonly code?: number) { super(message); }
  /** By its name: the line is shared by all copies that Next builds of this file. */
  static override [Symbol.hasInstance](value: unknown): boolean { return value instanceof Error && value.name === "EngineError"; }
}

interface Seen {
  epoch?: string;
  seq: number;
  /** What arrives while the past is still being asked for. */
  hold: EngineEvent[] | null;
  catchingUp: Promise<Snapshot> | null;
}
interface Waiting { ok(value: unknown): void; fail(error: Error): void }

export interface LinkOptions {
  /** Looked up again for each try: the address may change with a restart. */
  address: () => Promise<string | null>;
  token: string;
  onEvent: (event: EngineEvent) => void;
  onState?: (connected: boolean) => void;
}

const BEAT_MS = 15_000;
/** So long it may take to say that it is there. */
const LATE_MS = 10_000;
/** And so long for everything else: it does one after the other, and some of it takes a while. */
const STUCK_MS = 300_000;

const NEEDED = ["durable-admission-v1", "event-replay-v1"];
/** Whatever was told so often to end does it as soon as it can. */
const ENOUGH_LOOKS = 40;
const NOTHING: Pick<Snapshot, "running" | "messages" | "pending"> = { running: false, messages: [], pending: [] };

export class EngineLink {
  #socket: WebSocket | null = null;
  #count = 0;
  #calls = new Map<string, Waiting>();
  #seen = new Map<string, Seen>();
  #closed = false;
  #ready = false;
  #opening: Promise<void> | null = null;

  constructor(private readonly options: LinkOptions) {}

  get connected(): boolean { return this.#ready; }

  /** Resolves once connected. Keeps trying until then. */
  start(): Promise<void> {
    return (this.#opening ??= this.#connect().finally(() => { this.#opening = null; }));
  }

  async #connect(): Promise<void> {
    for (let wait = 500; !this.#closed; wait = Math.min(wait * 2, 5000)) {
      try { return await this.#open(); } catch { await new Promise((resolve) => setTimeout(resolve, wait)); }
    }
    throw new Error("The line was closed.");
  }

  async #open(): Promise<void> {
    const address = await this.options.address();
    if (!address) throw new Error("The engine isn't running.");
    await new Promise<void>((resolve, reject) => {
      const socket = this.#socket = new WebSocket(`ws://${address}/api/ws?token=${encodeURIComponent(this.options.token)}`);
      const lost = (why: string) => { // Once per socket. Never wait for "close" alone.
        if (this.#socket !== socket) return;
        this.#socket = null;
        clearInterval(beat);
        clearTimeout(slow);
        for (const call of this.#calls.values()) call.fail(new Error(why));
        this.#calls.clear();
        try { socket.close(); } catch { /* it is gone */ }
        reject(new Error(why));
        if (!this.#ready) return;
        this.#ready = false;
        this.options.onState?.(false);
        if (!this.#closed) void this.start().catch(() => {});
      };
      const slow = setTimeout(() => lost("no greeting"), 15_000);
      // A killed container sends no "close": without this heartbeat the line would hang for ever.
      const beat = setInterval(() => {
        // The first it answers at once. The second waits its turn like everything else.
        for (const [sign, within] of [["gateway.ping", LATE_MS], ["ping", STUCK_MS]] as const) {
          const late = setTimeout(() => lost("no answer"), within);
          this.call(sign).catch(() => {}).finally(() => clearTimeout(late));
        }
      }, BEAT_MS);
      socket.onerror = socket.onclose = () => lost("connection lost");
      socket.onmessage = async ({ data }) => {
        if (this.#socket !== socket) return;
        const frame = JSON.parse(String(data)) as { id?: string; method?: string; params?: EngineEvent; result?: unknown; error?: { message?: string; code?: number } };
        if (frame.method === "event" && frame.params?.type === "gateway.ready") {
          clearTimeout(slow);
          try {
            const { capabilities = [] } = await this.call<{ capabilities?: string[] }>("runtime.describe");
            const missing = NEEDED.filter((name) => !capabilities.includes(name));
            if (missing.length) throw new Error(`This engine can't do ${missing.join(", ")}.`);
            for (const session of this.#seen.keys()) await this.watch(session).catch((error) => { if (!(error instanceof EngineError)) throw error; });
            this.#ready = true;
            this.options.onState?.(true);
            resolve();
          } catch (error) { lost(error instanceof Error ? error.message : "failed"); }
        } else if (frame.method === "event" && frame.params) this.#event(frame.params);
        else if (frame.id !== undefined) {
          const call = this.#calls.get(frame.id);
          this.#calls.delete(frame.id);
          if (frame.error) call?.fail(new EngineError(frame.error.message ?? "failed", frame.error.code));
          else call?.ok(frame.result);
        }
      };
    });
  }

  call<T = unknown>(method: string, params: object = {}): Promise<T> {
    return new Promise<T>((ok, fail) => {
      if (this.#socket?.readyState !== WebSocket.OPEN) return fail(new Error("not connected"));
      const id = `c${++this.#count}`;
      this.#calls.set(id, { ok: ok as (value: unknown) => void, fail });
      this.#socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  #event(event: EngineEvent): void {
    const seen = this.#seen.get(event.session_id);
    if (seen?.hold) { seen.hold.push(event); return; } // Catching up: keep the order.
    if (event.type === "session.replay_gap") {
      // We were too slow, so the engine doesn't tell us anything more of it until we ask again.
      if (seen) void Promise.resolve(seen.catchingUp).catch(() => {}).then(() => this.watch(event.session_id)).catch(() => {});
      return;
    }
    if (seen && event.seq !== undefined) {
      if (event.replay_epoch === seen.epoch && event.seq <= seen.seq) return; // Heard already.
      seen.epoch = event.replay_epoch;
      seen.seq = event.seq;
    }
    this.options.onEvent(event);
  }

  /**
   * Listen to a conversation. After a lost connection this also delivers what was missed, in order.
   * It is repeated by itself whenever the line comes back.
   */
  watch(session: string): Promise<Snapshot> {
    let seen = this.#seen.get(session);
    if (!seen) this.#seen.set(session, seen = { seq: 0, hold: null, catchingUp: null });
    const now = seen;
    return (now.catchingUp ??= this.#catchUp(session, now).finally(() => { now.catchingUp = null; }));
  }

  async #catchUp(session: string, seen: Seen): Promise<Snapshot> {
    seen.hold = [];
    try {
      const snapshot = await this.call<Snapshot>("session.resume", { session_id: session });
      const same = seen.epoch === snapshot.replay_epoch;
      const missed = same || snapshot.running
        ? await this.call<{ events: EngineEvent[]; snapshot_required?: boolean }>("session.events.since", { session_id: session, last_sequence: same ? seen.seq : 0, replay_epoch: snapshot.replay_epoch })
        : { events: [] };
      let { events } = missed;
      if (!same || missed.snapshot_required) { // The first time, or the engine restarted, or too much was missed.
        events = snapshot.running ? events.filter((event) => event.execution_generation === snapshot.execution_generation) : [];
        seen.epoch = snapshot.replay_epoch;
        seen.seq = events.length ? 0 : snapshot.last_sequence;
        this.options.onEvent({ type: "snapshot", session_id: session, payload: { ...snapshot }, missed: snapshot.running && !events.length });
      }
      const held = seen.hold;
      seen.hold = null;
      for (const event of [...events, ...held]) this.#event(event);
      return snapshot;
    } catch (error) {
      if (error instanceof EngineError) { // It doesn't know this conversation (any more).
        this.#seen.delete(session);
        this.options.onEvent({ type: "snapshot", session_id: session, payload: { ...NOTHING } });
      }
      throw error;
    } finally {
      seen.hold = null;
    }
  }

  /** Everything that happened there until now was heard. */
  watching(session: string): boolean {
    const seen = this.#seen.get(session);
    return seen?.epoch !== undefined && !seen.catchingUp;
  }

  /** Nobody wants to hear about this conversation any more. */
  leave(session: string): void { this.#seen.delete(session); }

  async create(options: { toolsets?: string[] } = {}): Promise<string> {
    const made = await this.call<{ session_id: string; replay_epoch: string; last_sequence: number }>("session.create", {
      // Follow: otherwise a conversation keeps the brain it was born with.
      source: "gui", follow_profile_config: true, ...options, client: { name: "switchyard", version: process.env.SWITCHYARD_VERSION || "dev", kind: "web" },
    });
    this.#seen.set(made.session_id, { epoch: made.replay_epoch, seq: made.last_sequence, hold: null, catchingUp: null });
    return made.session_id;
  }

  /**
   * `id`: the same one twice is one message. `event`: something that happened,
   * not something the owner typed. `pictures`: small JPEGs, in letters.
   */
  async send(session: string, text: string, id: string, { event = false, pictures = [] }: { event?: boolean; pictures?: string[] } = {}): Promise<PendingTurn> {
    const attachments: { path: string; mime: string }[] = [];
    for (const content of pictures) {
      const { path, mime } = await this.call<{ path: string; mime: string }>("image.attach_bytes", { session_id: session, content_base64: content, filename: "picture.jpg" });
      attachments.push({ path, mime });
    }
    return this.call("prompt.submit", { session_id: session, submission_id: id, text, ...(event ? { display_kind: "hidden" } : {}), ...(attachments.length ? { attachments } : {}) });
  }

  /**
   * Ends what the engine does in a conversation and what it still has to do
   * there, and looks until nothing is left. `names`: what may just be on its way.
   * `jobs` gets the names of what its helpers and programs worked on: some may
   * have ended a moment ago, and it would still report about them.
   */
  async quiet(session: string, names: readonly string[], jobs: Set<string>): Promise<void> {
    const ask = <T>(method: string, params: object = {}) => this.call<T>(method, { session_id: session, ...params });
    // What has ended by itself meanwhile isn't found any more. The next look shows it.
    const whatever = (error: unknown) => { if (!(error instanceof EngineError)) throw error; };
    // This it does at once. Every look waits for whatever it is just at, also for somebody else.
    if (names.length) await ask("prompt.cancel", { input_ids: names }).catch(whatever);
    for (let look = 1; ; look++) {
      const { pending } = await ask<Snapshot>("session.resume", { omit_messages: true });
      if (names.length || pending.length) await ask("prompt.cancel", { input_ids: names, admission_ids: pending.map(({ admission_id }) => admission_id) });
      for (const one of pending) if (one.status === "unknown") await this.letGo(session, one).catch(whatever);
      // Only after that: until its end it can send helpers and start programs.
      const [{ subagents = [], delegations = [], outcomes = [] }, { processes = [] }] = await Promise.all([
        ask<Partial<Record<"subagents" | "delegations" | "outcomes", { delegation_id: string }[]>>>("subagent.list"),
        ask<{ processes?: { session_id: string; status: string }[] }>("process.list"),
      ]);
      for (const { delegation_id } of [...subagents, ...delegations, ...outcomes]) jobs.add(delegation_id);
      for (const { session_id } of processes) jobs.add(session_id);
      const programs = processes.filter(({ status }) => status === "running");
      // One by one: about those that end together with the helpers it would report.
      for (const { session_id: process_id } of programs) await ask("process.kill", { process_id }).catch(whatever);
      // Also helpers that still wait for their turn. They are in no list.
      const ended = await ask<{ killed: number; delegations: number }>("process.stop");
      if (!pending.length && !subagents.length && !programs.length && !ended.killed && !ended.delegations || look >= ENOUGH_LOOKS) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** What ran when the engine crashed blocks everything after it until somebody lets go of it. */
  letGo(session: string, { admission_id, execution_generation }: PendingTurn): Promise<unknown> {
    return this.call("prompt.resolve_unknown", { session_id: session, admission_id, execution_generation });
  }

  close(): void {
    this.#closed = true;
    this.#ready = false;
    this.#socket?.close();
  }
}
