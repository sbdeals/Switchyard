/** Against a real Docker. Only with SWITCHYARD_LIVE_DOCKER=1. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import Docker from "dockerode";
import { closeTerminal, followTerminal, openTerminal, resizeTerminal, terminalFor, typeInto } from "./terminals";

const docker = new Docker();
const NAME = "switchyard-live-terminal";
const who = { who: "sam", cols: 80, rows: 24 };
const shell = { container: NAME, app: null, command: ["sh"], env: { GREETING: "hello" } };

/** Reads on until the text is there. */
async function until(id: string, wanted: RegExp): Promise<string> {
  let seen = "";
  for await (const piece of followTerminal(id, 0, AbortSignal.timeout(5_000))) {
    if (piece.kind === "text") seen += piece.bytes.toString("utf8");
    if (wanted.test(seen)) return seen;
    if (piece.kind === "end") throw new Error(`It ended with ${piece.code}: ${seen}`);
  }
  throw new Error(`Only this came: ${JSON.stringify(seen)}`);
}

async function running(): Promise<string> {
  const { Processes } = await docker.getContainer(NAME).top({ ps_args: "-eo pid,args" }) as { Processes: string[][] };
  return Processes.map(([, args]) => args).join("\n");
}

describe.runIf(process.env.SWITCHYARD_LIVE_DOCKER === "1")("a real terminal", () => {
  const make = async (image: string, Cmd?: string[]) => {
    const container = await docker.createContainer({ name: NAME, Image: image, ...(Cmd ? { Cmd, Entrypoint: [] } : {}) });
    await container.start();
  };
  beforeAll(() => make("alpine:latest", ["sleep", "600"]));
  afterAll(() => docker.getContainer(NAME).remove({ force: true }));

  it("first ends what an earlier Switchyard left behind", async () => {
    const lost = await docker.getContainer(NAME).exec({ Cmd: ["sleep", "803"], Tty: true, AttachStdin: true, Env: ["SWITCHYARD_TERMINAL=term_before"] });
    (await lost.start({ hijack: true, stdin: true })).destroy();
    await vi.waitFor(async () => expect(await running()).toContain("sleep 803"), 3_000);
    await openTerminal({ ...shell, ...who, key: "zero" });
    await vi.waitFor(async () => expect(await running()).not.toContain("sleep 803"), 3_000);
    expect(await running()).toContain("sleep 600");
  }, 20_000);

  it("has a size, runs what is typed, and ends all of it when it is closed", async () => {
    const { id } = await openTerminal({ ...shell, ...who, key: "one" });
    const other = await openTerminal({ ...shell, ...who, key: "two" });
    typeInto(other.id, "sleep 802\r");
    typeInto(id, "stty size; echo $GREETING; tty\r");
    expect(await until(id, /pts\/\d/)).toMatch(/24 80\r\nhello\r\n\/dev\/pts/);
    resizeTerminal(id, 100, 40);
    // The size goes to Docker as a request and the letters go straight in, so on a busy computer they are there first.
    typeInto(id, "until stty size | grep '40 100'; do sleep 0.1; done\r");
    await until(id, /\n40 100/);
    typeInto(id, "sleep 801\r");
    await vi.waitFor(async () => expect(await running()).toMatch(/sleep 801[^]*sleep 802|sleep 802[^]*sleep 801/), 3_000);
    await closeTerminal(id);
    await vi.waitFor(async () => expect(await running()).not.toContain("sleep 801"), 3_000);
    expect(await running()).toContain("sleep 802");
  }, 20_000);

  it("makes room with a shell in which nothing runs, and leaves a job alone", async () => {
    const ids: string[] = [];
    // One that is still open from the test before has a job in it, too.
    for (let i = 0; i < 6; i++) ids.push((await openTerminal({ ...shell, ...who, key: `room ${i}` })).id);
    typeInto(ids[0], "sleep 804 &\r");
    typeInto(ids[1], "sleep 805\r");
    // Between two of its commands only the shell is there.
    typeInto(ids[2], "while sleep 0.1; do echo again; done\r");
    await until(ids[2], /again\r\nagain/);
    await vi.waitFor(async () => expect(await running()).toMatch(/sleep 804[^]*sleep 805|sleep 805[^]*sleep 804/), 3_000);
    for (const key of ["more", "and more"]) await openTerminal({ ...shell, ...who, key });
    expect(ids.map((id) => terminalFor(id, "sam") !== null)).toEqual([true, true, true, false, true, true]);
    expect(await running()).toMatch(/sleep 804[^]*sleep 805|sleep 805[^]*sleep 804/);
    for (const id of ids) await closeTerminal(id);
  }, 30_000);

  it("tells how a program ended", async () => {
    const { id } = await openTerminal({ ...shell, ...who, key: "three" });
    typeInto(id, "exit 7\r");
    await expect(until(id, /never/)).rejects.toThrow("ended with 7");
  }, 20_000);

  it("says so when there is no shell, and when the app is off", async () => {
    await expect(openTerminal({ ...shell, container: "switchyard-live-nothing", ...who, key: "five" })).rejects.toThrow("isn't running");
    await docker.getContainer(NAME).exec({ Cmd: ["rm", "/bin/sh"] }).then((run) => run.start({}));
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    await expect(openTerminal({ ...shell, ...who, key: "six" })).rejects.toThrow("no shell");
    await docker.getContainer(NAME).stop({ t: 0 });
    await expect(openTerminal({ ...shell, ...who, key: "seven" })).rejects.toThrow("isn't running");
  }, 20_000);
});
