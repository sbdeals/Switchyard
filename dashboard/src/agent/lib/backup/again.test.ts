import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { shell } from "../../../../backup/pretend";

interface There { id: string; name: string; running: boolean; policy: string; started: boolean; anew?: boolean; body?: { NetworkingConfig?: unknown; Env?: string[] } }

/** The part of backup.sh that makes containers again. Docker has `there`, and doesn't do what `broken` says, such as "start switchyard". */
async function makeAgain(what: string, names: Record<string, string>, { broken, there = [] }: { broken?: string; there?: There[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-again-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "rebuild"));
  writeFileSync(join(dir, "rebuild", "containers.json"), JSON.stringify(Object.entries(names).map(([name, network], i) => ({
    Id: `${i}`.repeat(64), Name: `/${name}`, Config: { Image: `${name}:1`, Hostname: "old", Env: ["A=1"] }, HostConfig: { NetworkMode: network, RestartPolicy: { Name: "unless-stopped" } },
    NetworkSettings: { Networks: { [network]: { Aliases: [name] } } },
  }))));
  const all = [...there], started: string[] = [], calls: string[] = [];
  /** After every call: is there a Switchyard if the power goes off now, and Docker starts what it would start? */
  const afterCut: Record<string, string[]> = {};
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; }).on("end", () => {
      const { pathname, searchParams } = new URL(request.url!, "http://docker");
      const [, kind, name, action] = pathname.split("/");
      const answer = (status: number, said?: unknown) => { response.writeHead(status).end(said && JSON.stringify(said)); };
      if (kind !== "containers") return answer(200, {});
      const one = all.find((each) => each.id === name || each.name === name);
      const call = `${request.method === "DELETE" ? "delete" : action ?? name} ${name === "create" ? searchParams.get("name") : one?.name ?? name}`;
      if (request.method === "GET") {
        return one ? answer(200, { Id: one.id, Name: `/${one.name}`, Config: { Image: "switchyard:2" }, HostConfig: { RestartPolicy: { Name: one.policy } }, NetworkSettings: { Networks: { "dokploy-network": {} } } }) : answer(404, { message: "no such container" });
      }
      calls.push(call);
      const done = () => { afterCut[call] = all.filter(({ policy, running, started }) => started && (policy === "always" || running)).map((each) => each.name); answer(204); };
      if (call === broken) return answer(500, { message: "port is already allocated" });
      if (name === "create") {
        const made = JSON.parse(body);
        all.push({ id: `new-${all.length}`, name: searchParams.get("name")!, running: false, started: false, policy: made.HostConfig.RestartPolicy.Name, body: made });
        return done();
      }
      if (!one) return answer(404, { message: "no such container" });
      if (request.method === "DELETE") all.splice(all.indexOf(one), 1);
      else if (action === "start") { one.running = one.started = true; started.push(one.name); }
      else if (action === "restart") one.running = one.anew = true;
      else if (action === "stop") one.running = false;
      else if (action === "rename") {
        const to = searchParams.get("name")!;
        if (all.some((each) => each.name === to)) return answer(409, { message: "in use" });
        one.name = to;
      } else if (action === "update") one.policy = JSON.parse(body).RestartPolicy.Name;
      done();
    });
  });
  await new Promise<void>((done) => server.listen(join(dir, "docker.sock"), done));
  onTestFinished(() => { server.close(); });
  const { code, said } = await shell(dir, `make_again "$ROOT" ${what}; code=$?; cat /tmp/words; exit $code`);
  const made = Object.fromEntries(all.filter(({ body }) => body).map((each) => [each.name, each.body!]));
  return { made, started, said, code, calls, all, afterCut };
}

const all = { "dokploy-traefik": "dokploy-network", "switchyard-panel": "dokploy-network", "switchyard-starter": "none", switchyard: "dokploy-network" };
const old = (): There => ({ id: "old-1", name: "switchyard", running: true, started: true, policy: "unless-stopped" });

test("everything around the apps is made again, and Switchyard only at the end", async () => {
  const { made, started, code } = await makeAgain("routers", all);
  expect(started).toEqual(["dokploy-traefik", "switchyard-panel", "switchyard-starter"]);
  expect(made["switchyard-panel"].NetworkingConfig).toEqual({ EndpointsConfig: { "dokploy-network": { Aliases: ["switchyard-panel"] } } });
  expect(made["switchyard-starter"].NetworkingConfig).toBeUndefined();
  expect(code).toBe(0);
  expect((await makeAgain("switchyard", all)).started).toEqual(["switchyard"]);
});

test("one that can't be made doesn't hold up the others", async () => {
  const { started, said, code } = await makeAgain("routers", all, { broken: "start switchyard-panel" });
  expect(started).toEqual(["dokploy-traefik", "switchyard-starter"]);
  expect(said).toEqual(["switchyard-panel: port is already allocated"]);
  expect(code).toBe(1);
});

test("a new Switchyard takes the place of the old one, and at every moment one starts by itself after a power cut", async () => {
  const { all: left, calls, code, afterCut } = await makeAgain("switchyard", all, { there: [old()] });
  expect(code).toBe(0);
  expect(left).toEqual([expect.objectContaining({ name: "switchyard", running: true, policy: "unless-stopped", body: expect.objectContaining({ Image: "switchyard:1", Env: ["A=1"] }) })]);
  expect(calls.length).toBeGreaterThan(5);
  for (const call of calls) expect({ call, starts: afterCut[call].length }).toEqual({ call, starts: expect.toSatisfy((many: number) => many > 0) });
});

test("if the new Switchyard can't take its place, the old one goes on, with the notes that are there now", async () => {
  for (const broken of ["create switchyard-new", "update switchyard", "stop switchyard", "rename switchyard", "rename switchyard-new", "start switchyard"]) {
    const { all: left, code, said } = await makeAgain("switchyard", all, { there: [old()], broken });
    expect({ broken, left, code, said }).toEqual({ broken, left: [{ ...old(), anew: true }], code: 1, said: ["switchyard: port is already allocated"] });
  }
});
