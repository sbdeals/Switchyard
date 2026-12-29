import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listActivity } from "./core/activity";

type Person = { email: string; name: string; role: string; apps: string[] };
const world = vi.hoisted(() => ({
  people: {} as Record<string, { email: string; name: string; role: string; apps: string[] } | undefined>,
  running: new Set<string>(),
  opened: [] as { container: string; command: string[]; user?: string; heard: string[]; say(text: string): void }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("dockerode", () => ({
  default: class {
    getContainer = (container: string) => ({
      exec: async (options: { Cmd: string[]; User?: string; Tty?: boolean }) => {
        const line = new PassThrough();
        const heard: string[] = [];
        line.write = ((text: string | Buffer) => { heard.push(String(text)); return true; }) as never;
        if (options.Tty) {
          world.opened.push({ container, command: options.Cmd, user: options.User, heard, say: (text) => { line.push(text); } });
          line.push("$ ");
        } else queueMicrotask(() => line.push(null));
        return { start: async () => line, resize: async () => {}, inspect: async () => ({ ExitCode: 0, Running: false }) };
      },
    });
  },
}));
const personOf = (request: Request): Person => {
  const person = world.people[request.headers.get("cookie") ?? ""];
  if (!person) throw Object.assign(new Error("signed out"), { status: 401 });
  return person;
};
vi.mock("./dokploy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./dokploy")>(),
  accountForRequest: async (request: Request) => personOf(request),
  knownAppNamesForRequest: async (request: Request, options?: { requireEditor?: boolean }) => {
    const person = personOf(request);
    return new Set(options?.requireEditor && person.role === "member" ? [] : person.apps);
  },
}));
vi.mock("./docker", async (importOriginal) => ({
  ...await importOriginal<typeof import("./docker")>(),
  findContainerId: async (app: string) => (world.running.has(app) ? `${app}.1` : null),
}));
vi.mock("./gateway/workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("./gateway/workspace")>(),
  findApp: async (app: string) => ({ appName: app }),
  targetOf: ({ appName }: { appName: string }) => ({ kind: "application", id: appName, name: "Shop", project: "My Project" }),
}));

vi.mock("./assistant/coders", async (importOriginal) => ({
  ...await importOriginal<typeof import("./assistant/coders")>(),
  coderShell: async (id: string, signIn: boolean) => ({ container: "switchyard-assistant", command: [id, ...(signIn ? ["sign-in"] : [])], user: "10000" }),
}));

const { POST: open } = await import("@/app/api/agent/terminals/route");
const { GET: follow, POST: type, DELETE: close } = await import("@/app/api/agent/terminals/[id]/route");
const { closeTerminal } = await import("./core/terminals");

const ask = (who: string, body?: unknown, signal?: AbortSignal) => new Request("http://localhost/api/agent/terminals", {
  headers: { cookie: who }, signal, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
});
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const idOf = async (response: Response) => {
  const { id } = await response.json() as { id: string };
  opened.push(id);
  return id;
};

let round = 0;
beforeEach(() => {
  // Every test has its own app: a terminal that is open stays open.
  const app = `shop-${++round}`;
  world.people = {
    owner: { email: "owner@example.test", name: "Sam", role: "owner", apps: [app, "elsewhere"] },
    helper: { email: "helper@example.test", name: "Kim", role: "editor", apps: [app] },
    member: { email: "member@example.test", name: "Jo", role: "member", apps: [app] },
  };
  world.running = new Set([app]);
  world.opened.length = 0;
});
const app = () => `shop-${round}`;
/** One in which something may still run stays open, and there is only room for a few. */
const opened: string[] = [];
afterEach(async () => { for (const id of opened.splice(0)) await closeTerminal(id); });

describe("who gets a terminal", () => {
  it("nobody who isn't signed in", async () => {
    expect((await open(ask("", {}))).status).toBe(401);
    expect((await open(ask("", { app: app() }))).status).toBe(401);
    expect(world.opened).toHaveLength(0);
  });

  it("in the assistant's computer: only the owner, and never as root", async () => {
    expect((await open(ask("helper", {}))).status).toBe(403);
    expect((await open(ask("owner", {}))).status).toBe(200);
    expect(world.opened).toHaveLength(1);
    expect(world.opened[0]).toMatchObject({ container: "switchyard-assistant", user: "10000" });
  });

  it("requires editor access even when the member can see the app", async () => {
    expect((await open(ask("member", { app: app() }))).status).toBe(403);
    expect((await open(ask("helper", { app: app() }))).status).toBe(200);
    expect(world.opened[0].container).toBe(`${app()}.1`);
    expect((await open(ask("helper", { app: "elsewhere" }))).status).toBe(403);
    expect((await open(ask("owner", { app: "dokploy-postgres" }))).status).toBe(403);
    expect((await open(ask("owner", { app: ["dokploy"] }))).status).toBe(400);
    expect(world.opened).toHaveLength(1);
  });

  it("for Claude Code or Codex: only the owner, and nothing else by that way", async () => {
    expect((await open(ask("helper", { run: "claude" }))).status).toBe(403);
    expect((await open(ask("owner", { run: "bash" }))).status).toBe(400);
    expect((await open(ask("owner", { run: "claude", app: app() }))).status).toBe(400);
    expect(world.opened).toHaveLength(0);
    const program = await idOf(await open(ask("owner", { run: "claude" })));
    const signIn = await idOf(await open(ask("owner", { run: "claude", signIn: true })));
    expect(signIn).not.toBe(program);
    expect(world.opened.map(({ command }) => command)).toEqual([["claude"], ["claude", "sign-in"]]);
    expect(listActivity().slice(0, 2).map(({ title }) => title)).toEqual(["Opened the sign-in of Claude Code", "Opened Claude Code"]);
  });

  it("says when the app isn't running", async () => {
    const response = await open(ask("owner", { app: "elsewhere" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "It isn't running, so there is nothing to open a terminal in. Start it first." });
  });

  it("a terminal belongs to the person who opened it", async () => {
    const id = await idOf(await open(ask("helper", { app: app() })));
    expect((await type(ask("owner", { text: "rm -rf /\r" }), at(id))).status).toBe(404);
    expect((await follow(ask("owner"), at(id))).status).toBe(404);
    expect((await close(ask("owner"), at(id))).status).toBe(404);
    expect((await type(ask("helper", { text: "ls\r" }), at(id))).status).toBe(200);
    expect(world.opened[0].heard).toEqual(["ls\r"]);
  });

  it("is written down once, also when somebody comes back to it", async () => {
    const first = await idOf(await open(ask("helper", { app: app() })));
    expect(await idOf(await open(ask("helper", { app: app() })))).toBe(first);
    const written = listActivity().filter(({ target }) => target?.id === app());
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ title: "Opened a terminal", actor: { kind: "owner", name: "Kim" }, result: "done" });
  });
});

describe("the line of a terminal", () => {
  it("shows what comes, each piece with the place where the next one begins", async () => {
    const id = await idOf(await open(ask("owner", { app: app() })));
    const stop = new AbortController();
    const response = await follow(ask("owner", undefined, stop.signal), at(id));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toBe(`id: 2\ndata: ${JSON.stringify({ from: 0, bytes: btoa("$ ") })}\n\n`);
    world.opened[0].say("hello");
    expect((await reader.read()).value).toBe(`id: 7\ndata: ${JSON.stringify({ from: 2, bytes: btoa("hello") })}\n\n`);
    stop.abort();
    expect((await reader.read()).done).toBe(true);
  });

  it("ends for somebody who may not see the app any more, and the program with it", async () => {
    vi.useFakeTimers();
    try {
      const opening = open(ask("helper", { app: app() }));
      await vi.advanceTimersByTimeAsync(600);
      const id = await idOf(await opening);
      const reader = (await follow(ask("helper"), at(id))).body!.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read();
      await vi.advanceTimersByTimeAsync(65_000);
      world.opened[0].say("still theirs");
      expect((await reader.read()).value).toContain(btoa("still theirs"));
      world.people.helper!.apps = [];
      // Nothing is written meanwhile: a quiet line ends as well.
      await vi.advanceTimersByTimeAsync(31_000);
      const rest: string[] = [];
      for (let piece = await reader.read(); !piece.done; piece = await reader.read()) rest.push(piece.value);
      expect(rest.join("")).not.toContain("data: {\"from\"");
      world.people.helper!.apps = [app()];
      expect((await follow(ask("helper"), at(id))).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["the page has left", (_id: string, reader: ReadableStreamDefaultReader) => reader.cancel()],
    ["the program has ended", (id: string) => closeTerminal(id)],
  ])("asks for nobody's rights any more once %s", async (_what, end) => {
    vi.useFakeTimers();
    try {
      const opening = open(ask("helper", { app: app() }));
      await vi.advanceTimersByTimeAsync(600);
      const id = await idOf(await opening);
      const reader = (await follow(ask("helper"), at(id))).body!.getReader();
      let looks = 0;
      const { apps } = world.people.helper!;
      Object.defineProperty(world.people.helper!, "apps", { get: () => { looks++; return apps; } });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(looks).toBe(1);
      await end(id, reader);
      for (let piece = await reader.read(); !piece.done; piece = await reader.read());
      await vi.advanceTimersByTimeAsync(65_000);
      expect(looks).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends for somebody who signed out, and the program goes on for when they are back", async () => {
    vi.useFakeTimers();
    try {
      const opening = open(ask("helper", { app: app() }));
      await vi.advanceTimersByTimeAsync(600);
      const id = await idOf(await opening);
      const reader = (await follow(ask("helper"), at(id))).body!.getReader();
      await reader.read();
      const { helper } = world.people;
      world.people.helper = undefined;
      await vi.advanceTimersByTimeAsync(31_000);
      for (let piece = await reader.read(); !piece.done; piece = await reader.read());
      expect((await type(ask("helper", { text: "ls\r" }), at(id))).status).toBe(401);
      world.people.helper = helper;
      expect((await type(ask("helper", { text: "ls\r" }), at(id))).status).toBe(200);
      expect(world.opened[0].heard).toEqual(["ls\r"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("typing", () => {
  it("ends for somebody who may not see the app any more", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const id = await idOf(await open(ask("helper", { app: app() })));
      expect((await type(ask("helper", { text: "a" }), at(id))).status).toBe(200);
      world.people.helper!.apps = [];
      vi.setSystemTime(Date.now() + 5_001);
      expect((await type(ask("helper", { text: "env\r", size: { cols: 80, rows: 24 } }), at(id))).status).toBe(403);
      expect(world.opened[0].heard).toEqual(["a"]);
      // It is closed, also for whoever gets the right back later.
      world.people.helper!.apps = [app()];
      expect((await type(ask("helper", { text: "env\r" }), at(id))).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("in the assistant's computer ends for somebody who isn't an owner any more", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const id = await idOf(await open(ask("owner", {})));
      const heard = world.opened[0]?.heard ?? [];
      world.people.owner!.role = "member";
      vi.setSystemTime(Date.now() + 5_001);
      const before = heard.length;
      expect((await type(ask("owner", { text: "cat /etc/hermes/.env\r" }), at(id))).status).toBe(403);
      expect(heard).toHaveLength(before);
      expect((await close(ask("owner"), at(id))).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't look up all apps for every key", async () => {
    const id = await idOf(await open(ask("helper", { app: app() })));
    let looks = 0;
    const { apps } = world.people.helper!;
    Object.defineProperty(world.people.helper!, "apps", { get: () => { looks++; return apps; } });
    for (const key of "echo hello") expect((await type(ask("helper", { text: key }), at(id))).status).toBe(200);
    expect(looks).toBe(0);
  });
});
