// Pieces of the backup program, with real files and a Docker that only says what a test wants.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dockerWith, shell as run, type Yard } from "./pretend";

// Each of them starts many small programs.
vi.setConfig({ testTimeout: 30_000 });
let root: string;
const shell = (words: string, docker?: string) => run(root, words, { docker });

const name = (daysAgo: number) => `${new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replaceAll(":", "-")}Z`;
interface Made { reason?: string; only?: string; missing?: boolean; tested?: string | null }
/** A folder like the ones it makes. */
function copy(id: string, { reason = "night", only = "", missing = false, tested = "ok" }: Made = {}): string {
  const dir = path.join(root, "backups", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "about.tsv"), `reason\t${reason}\nonly\t${only}\n`);
  writeFileSync(path.join(dir, "parts.tsv"), `database\tshop-db\tshop-db\t5\tpostgres\n${missing ? "missing\tdokploy\tdokploy\t0\tIt is damaged\n" : "dokploy\tdokploy-postgres\tdokploy-postgres\t5\tpostgres\n"}`);
  if (tested !== null) writeFileSync(path.join(dir, "tested.tsv"), tested && `${tested}\t1700000000\t1\t2\t3\t\t\n`);
  return id;
}
const left = () => readdirSync(path.join(root, "backups")).filter((one) => !one.startsWith(".")).sort().reverse();

beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "switchyard-copies-")); mkdirSync(path.join(root, "backups")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe.skipIf(process.platform !== "linux")("which copies stay", () => {
  it("the newest ones", async () => {
    const [a, b, c] = [copy(name(1)), copy(name(2)), copy(name(3))];
    copy(name(4));
    expect((await shell('prune 3 ""')).complaints).toBe("");
    expect(left()).toEqual([a, b, c]);
  });

  it("the one that is being put back, whatever else is said", async () => {
    const [newest, chosen] = [copy(name(1)), copy(name(9))];
    copy(name(5));
    await shell(`prune 1 "" ${chosen}`);
    expect(left()).toEqual([newest, chosen]);
    // The three newest from before something was put back stay, and the chosen one can be older than those.
    const before = [copy(name(0.1), { reason: "before" }), copy(name(0.2), { reason: "before" }), copy(name(0.3), { reason: "before" })];
    const old = copy(name(20), { reason: "before" });
    await shell(`prune 7 "" ${old}`);
    expect(left()).toEqual([...before, newest, chosen, old]);
  });

  it("a complete one that was tested is never pushed out by others", async () => {
    const good = [copy(name(8)), copy(name(9))];
    const [newest] = [1, 2, 3, 4, 5].map((day) => copy(name(day), { missing: true }));
    await shell('prune 2 ""');
    expect(left()).toEqual([newest, ...good]);
    // Of those that weren't complete or not tested, as many as there is room for beside the good ones.
    const [failed, untested] = [copy(name(0.1), { tested: "failed" }), copy(name(0.2), { tested: "skipped" })];
    await shell('prune 4 ""');
    expect(left()).toEqual([failed, untested, ...good]);
    // Once there are enough good ones again, nobody needs the others.
    const again = [copy(name(0.01)), copy(name(0.02))];
    await shell('prune 2 ""');
    expect(left()).toEqual(again);
  });

  it("a new one gets room from those that would go after it anyway, and never from the last good one", async () => {
    const [newest, good] = [copy(name(1), { missing: true }), copy(name(2))];
    await shell("prune 2 everything");
    expect(left()).toEqual([good]);
    copy(newest, { missing: true });
    copy(name(3));
    await shell("prune 1 everything");
    expect(left()).toEqual([good]);
  });

  it("a copy of a single app doesn't push out one of everything", async () => {
    const whole = copy(name(9));
    const single = [1, 2, 3].map((day) => copy(name(day), { reason: "owner", only: "shop" }));
    await shell('prune 2 ""');
    expect(left()).toEqual([...single.slice(0, 2), whole]);
  });

  it("a date that is still to come doesn't make a copy the newest", async () => {
    const [ahead, further] = [copy(name(-30)), copy(name(-60))];
    const [a, b] = [copy(name(1)), copy(name(2))];
    await shell('prune 2 ""');
    expect(left()).toEqual([a, b]);
    // It stays as long as there is nothing better.
    rmSync(path.join(root, "backups", b), { recursive: true });
    copy(further); copy(ahead);
    await shell('prune 2 ""');
    expect(left()).toEqual([further, a]);
  });
});

describe.skipIf(process.platform !== "linux")("what is listed", () => {
  it("a result that was cut off doesn't swallow the next copy", async () => {
    const [a, b] = [copy(name(1), { tested: "" }), copy(name(2))];
    const { said } = await shell("list");
    expect(said.filter((line) => line.startsWith("copy\t")).map((line) => line.split("\t")[1])).toEqual([a, b]);
    expect(said.filter((line) => line.startsWith("test\t"))).toEqual(["test\tok\t1700000000\t1\t2\t3\t\t"]);
    expect(existsSync(path.join(root, "backups", b, "about.tsv"))).toBe(true);
  });
});

describe.skipIf(process.platform !== "linux")("whose container it is", () => {
  const TASK = "2c7u30jxupwt8ncgs7ebddjfw";
  // Id, state, name, and what its labels say of Swarm's service, of its stack, and of Compose's project.
  const containers = [
    ["1", "running", "evil-web-1", "shop", "shop-stack", "evil"],
    ["2", "running", `shop.1.${TASK}`, "shop", "victim", "victim"],
    ["3", "exited", `stack_db.1.${TASK}`, "stack_db", "stack", ""],
    ["4", "running", "by-hand", "shop", "", ""],
    ["5", "running", `other.1.${TASK}`, "shop", "", ""],
    ["6", "running", "shop.1.short", "shop", "", ""],
    ["7", "running", "plain"],
  ];
  const docker = `case "$1" in
    ps) printf '%s\\n' 1 2 4 5 6 ;;
    inspect) shift 3; for id; do grep "^$id	" "$ROOT/list"; done ;;
  esac`;
  beforeEach(() => { writeFileSync(path.join(root, "list"), containers.map((one) => `${one.join("\t")}\n`).join("")); });

  it("what an image says about itself doesn't count", async () => {
    expect((await shell("who 1 2 3 4 5 6 7", docker)).said).toEqual([
      "1\trunning\tevil\tevil-web-1\t",
      `2\trunning\tshop\tshop\tshop`,
      "3\texited\tstack\tstack_db\tstack_db",
      "4\trunning\tby-hand\tby-hand\t",
      `5\trunning\tother.1.${TASK}\tother.1.${TASK}\t`,
      "6\trunning\tshop.1.short\tshop.1.short\t",
      "7\trunning\tplain\tplain\t",
    ]);
    expect((await shell("who", docker)).said).toEqual([]);
  });

  it("only the real one is asked for its data", async () => {
    expect((await shell("running shop; container shop", docker)).said).toEqual(["2", "2"]);
    expect((await shell("composed evil; composed victim", docker)).said).toEqual(["1"]);
  });
});

// What is put back changes places with what was there. The power can go off at every step of that.
describe.skipIf(process.platform !== "linux").each(["a folder of Docker's own", "somewhere else"])("when files change places in %s", (where) => {
  const OLD = { "notes.db": "old", "notes.db-wal": "old", "pictures/1.png": "old" };
  const NEW = { "notes.db": "new", "pictures/2.png": "new", settings: "new" };
  const own = where !== "somewhere else";
  const volume = () => path.join(root, "volumes", "shop");
  const shop = () => (own ? path.join(volume(), "_data") : volume());
  const write = (folder: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(folder, name)), { recursive: true }); writeFileSync(path.join(folder, name), text); }
  };
  const read = () => Object.fromEntries((readdirSync(shop(), { recursive: true, withFileTypes: true })).filter((one) => one.isFile())
    .map((one) => path.join(one.parentPath, one.name)).map((file) => [path.relative(shop(), file), readFileSync(file, "utf8")]));

  /** Changes places, with the helper's own words, but here. The power goes off at step `cut`, after a part of it. */
  async function settle({ complete = true, cut = 0 } = {}) {
    mkdirSync(path.join(root, "bin"), { recursive: true });
    for (const name of ["mv", "rm", "rmdir", "mkdir", "chown", "chmod", "sync"]) {
      writeFileSync(path.join(root, "bin", name), `#!/bin/bash
        step=$(($(cat "$ROOT/steps") + 1)); echo $step >"$ROOT/steps"
        [ $step != ${cut} ] || { ${name === "mv" ? '[ "$1" != -t ] || /bin/mv "${@:1:3}"; ' : ""}kill -9 0; }
        ${name === "sync" ? "exit" : `exec /bin/${name} "$@"`}\n`, { mode: 0o755 });
    }
    writeFileSync(path.join(root, "steps"), "0");
    const there = shop().replace(root, "$ROOT");
    return shell(`
      besides(){ echo shop; echo elsewhere; }; still_off(){ :; }; noted(){ case "${complete} $1" in "true /laid") echo shop ;; "true /complete") ;; *) return 1 ;; esac; }
      into(){ [ $1 != elsewhere ] || { echo "$1 is made"; return 125; }; local to=\${1/#shop/${there}} words; words=\${2//\\/to/$to}; shift 2; [ $# = 0 ] || export "$2"; bash -c "set -eo pipefail; new=$to/.switchyard-new; $words"; }
      settle`, `[ "\${@: -1}" != elsewhere ] || exit 1; ${own ? `[ "$1 $2" != "volume inspect" ] || echo "${there}"` : ""}`);
  }
  const lay = () => { rmSync(volume(), { recursive: true, force: true }); write(shop(), OLD); write(path.join(shop(), ".switchyard-new"), NEW); };

  it("nothing changes if not all of it was complete", async () => {
    lay();
    expect((await settle({ complete: false })).said).toEqual([]);
    expect(read()).toEqual(OLD);
  });

  it("all of the new is there in the end and nothing else, wherever it was cut off, and whatever an app wrote that was too early", async () => {
    let cut = 0;
    for (let code = -1; code !== 0; ) {
      lay();
      cut++;
      ({ code } = await settle({ cut }));
      if (code === 0) break;
      // As long as something is missing, what an app writes belongs to nothing.
      const missing = [shop(), volume()].some((folder) => existsSync(path.join(folder, ".switchyard-new")));
      if (missing && existsSync(shop()) && !existsSync(path.join(shop(), "notes.db-wal"))) write(shop(), { "notes.db-wal": "early", "early/1": "early" });
      const { said, complaints } = await settle();
      expect({ cut, said, complaints, files: read() }).toEqual({ cut, said: ["changed"], complaints: "", files: NEW });
    }
    expect(read()).toEqual(NEW);
    expect(readdirSync(volume())).toEqual(own ? ["_data"] : expect.anything());
    expect(cut).toBeGreaterThan(own ? 5 : 9);
  });

  it.runIf(own)("whoever runs already goes on with the old ones only, whatever it writes", async () => {
    lay();
    // A database opens its files where it is, by their names, also those that it hadn't opened yet.
    const early = spawn("bash", ["-c", "read -r; echo early >notes.db; echo early >settings; mkdir -p pictures; echo early >pictures/2.png"], { cwd: shop(), stdio: ["pipe", "ignore", "ignore"] });
    expect((await settle()).said).toEqual(["changed"]);
    early.stdin.end("\n");
    await new Promise((done) => early.on("close", done));
    expect(read()).toEqual(NEW);
  });
});

// Not everybody asks Switchyard before starting an app: Dokploy does so when its code has changed.
describe.skipIf(process.platform !== "linux")("while files change places", () => {
  const orders = `orders.1.${"x".repeat(25)}`;
  const yard = (more: Partial<Yard> = {}): Yard => ({
    containers: [
      { id: "11", name: "shop-web-1", on: true, rule: "always", volumes: ["shop"] }, { id: "12", name: "shop-old-1", on: false, rule: "unless-stopped", volumes: ["shop"] },
      { id: "13", name: "crashes", on: true, rule: "on-failure:5", volumes: ["shop"] }, { id: "14", name: "other", on: true, rule: "always", volumes: ["other"] },
      { id: "21", name: orders, on: true, volumes: ["orders"], service: "orders" },
    ],
    services: { orders: 2 }, ...more,
  });
  const rules = (all: Yard) => all.containers.slice(0, 4).map(({ rule }) => rule);
  const switchOff = 'me=me; img=img; into(){ docker "$1" changes; echo "$1 changes"; }; switch_off "beside:shop beside:orders" "shop orders" && laid="shop orders"';
  const words = `${switchOff} && still_off shop orders && complete files && wake`;
  /** What was said and done. */
  async function ask(all: Yard, what: string, before = "") {
    const { docker, did, close } = await dockerWith(root, all);
    try { const { said, code } = await shell(what, `${before}${docker}`); return { said, code, did }; } finally { close(); }
  }

  it("distinguishes literal container names, restore aliases and substring filters", async () => {
    const names = ["shop.web", "shop-web", "switchyard-new", "switchyard-before", "switchyard-newer", "dokploy-postgres"];
    const all = yard({ containers: names.map((name, i) => ({ id: String(i + 1), name, on: false, volumes: [] })) });
    expect(await ask(all, `docker ps -aq -f 'name=^/?shop.web$'
docker ps -aq -f 'name=^/?switchyard-(new|before)$'
docker ps -aq -f name=dokploy`)).toEqual({ code: 0, said: ["1", "3", "4", "6"], did: [] });
  });

  it("everybody who uses them is off, and afterwards as it was", async () => {
    const all = yard();
    expect(await ask(all, words)).toEqual({ code: 0, said: ["shop changes", "orders changes", "changed"], did: [`off ${orders}`, "off shop-web-1", "off crashes", "on shop-web-1", "on crashes", `on ${orders}`, "nobody waits anymore"] });
    expect(rules(all)).toEqual(rules(yard()));
    expect(all.services).toEqual({ orders: 2 });
  });

  it("no rule of Docker starts one in between, also not after a power cut", async () => {
    const all = yard();
    await ask(all, switchOff);
    expect(rules(all)).toEqual(["no", "unless-stopped", "no", "always"]);
    // Whoever comes after the power cut knows from the list how it was.
    expect((await ask(all, "me=me; img=img; into(){ :; }; wake")).code).toBe(0);
    expect(rules(all)).toEqual(rules(yard()));
    expect(all.containers.map(({ on }) => on)).toEqual(yard().containers.map(({ on }) => on));
  });

  it("one that runs on every computer has no number, and is off and on again like the others", async () => {
    const all = yard({ services: { orders: "every" } });
    expect(await ask(all, switchOff)).toMatchObject({ code: 0, did: [`off ${orders}`, "off shop-web-1", "off crashes"] });
    expect([all.services, all.keeper?.list]).toEqual([{ orders: 0 }, expect.stringContaining("service:orders=every")]);
    expect((await ask(all, "me=me; img=img; into(){ :; }; wake")).did).toContain(`on ${orders}`);
    expect(all.services).toEqual({ orders: "every" });
  });

  it("one that Swarm has replaced, but that somebody started again, goes off with the others and stays off", async () => {
    const all = yard(), name = `orders.1.${"y".repeat(25)}`;
    all.containers.push({ id: "22", name, on: true, volumes: ["orders"], service: "orders", replaced: true });
    const { code, did } = await ask(all, words);
    expect([code, did.filter((line) => line.endsWith(name)), did.filter((line) => line.endsWith(orders))]).toEqual([0, [`off ${name}`], [`off ${orders}`, `on ${orders}`]]);
  });

  it("whoever was started before that is switched off again, and goes on afterwards", async () => {
    const all = yard({ also: [{ after: "stop -t", on: ["11", "12", "21"] }] });
    const { said, did } = await ask(all, words);
    expect(said).toEqual(["shop changes", "orders changes", "changed"]);
    const early = did.indexOf("on shop-old-1");
    expect(did.slice(early - 1)).toEqual(["on shop-web-1", "on shop-old-1", `on ${orders}`, `off ${orders}`, "off shop-web-1", "off shop-old-1", "on shop-web-1", "on crashes", `on ${orders}`, "on shop-old-1", "nobody waits anymore"]);
    expect(rules(all)).toEqual(rules(yard()));
  });

  it("whoever was started in the middle of it works on files that are gone, and starts anew", async () => {
    const all = yard({ also: [{ after: "shop changes", on: ["12"] }] });
    const { said, did } = await ask(all, words);
    expect(said).toEqual(["shop changes", "orders changes", "changed"]);
    expect(did.filter((line) => line.endsWith("shop-old-1"))).toEqual(["on shop-old-1", "off shop-old-1", "on shop-old-1"]);
    expect(did.indexOf("off shop-old-1")).toBeLessThan(did.indexOf("on shop-web-1"));
  });

  it("nothing changes if somebody starts one again and again", async () => {
    const all = yard({ also: Array.from({ length: 6 }, () => ({ after: "stop -t", on: ["11"] })) });
    expect(await ask(all, `${words} || { cat /tmp/words; false; }`)).toMatchObject({ code: 1, said: ["Something starts it again and again."] });
  });

  it("nobody is forgotten while Docker doesn't answer", async () => {
    const all = yard();
    await ask(all, switchOff);
    expect((await shell("wake", "echo Cannot connect to the Docker daemon >&2; exit 1")).code).not.toBe(0);
    // It answers, but doesn't know its services yet.
    expect(await ask(all, "wake", '[ "$1" != service ] || { echo The swarm does not have a leader >&2; exit 1; }; ')).toMatchObject({ code: 1, did: [] });
    expect(all.keeper?.list).toContain("service:orders=2");
    // Nobody is there who has to be woken.
    expect(await ask({ containers: [], services: {} }, "wake")).toEqual({ code: 0, said: [], did: [] });
  });

  it("nobody is switched off again for what has changed places before", async () => {
    const put = (name: string) => `remember beside:${name} && put_volume c1 ${name} ${name} && complete && wake; `;
    expect((await ask(yard(), `me=me; img=img; into(){ case $2 in *'mkdir $new'*) ;; *) echo "$1 changes" ;; esac; }; ${put("shop")}${put("orders")}`)).said).toEqual(["shop changes", "changed", "orders changes", "changed"]);
  });

  // Dokploy keeps files of apps in its own folder, and doesn't start a stack again whose settings are the same.
  it("whoever has only a part of a folder is off as well, but the way to Switchyard stays open", async () => {
    const own = `${root}/etc/dokploy`, all = yard();
    all.containers[0].volumes = [`${own}/compose/shop/files/data`]; all.containers[3].volumes = [`${own}-old`];
    all.containers[4].volumes = [`${own}/applications/orders/files/settings`];
    all.containers.push(...["dokploy-traefik", "switchyard-http-logs", "switchyard"].map((name, i) => ({ id: `4${i}`, name, on: true, volumes: [`${own}/traefik/dynamic`] })));
    expect(await ask(all, 'me=me; img=img; into(){ :; }; switch_off beside:/etc/dokploy /etc/dokploy && still_off /etc/dokploy && complete && wake')).toEqual({ code: 0, said: ["changed"],
      did: [`off ${orders}`, "off shop-web-1", "on shop-web-1", `on ${orders}`, "nobody waits anymore"] });
  });

  it("a database in a folder of its app changes places with all of Dokploy's folder", async () => {
    for (const folder of ["tmp/now", "backups/copy/volumes"]) mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, "backups/copy/etc-dokploy.1.tar"), "");
    const put = async (places: string, databases = "photos") => {
      const all = yard();
      const { said } = await ask(all, `me=me; img=img; start_server(){ :; }; fill(){ :; }; drop_server(){ :; }; into(){ case $2 in *'cp -a'*|*tar*) echo "$1 gets it" ;; esac; }
        for one in photos:/etc/dokploy/compose/photos/files/db away:/etc/dokploy-disk/db; do echo '{ "engine": "postgres", "volumes": [{ "name": "'\${one#*:}'", "at": "/data" }] }' >/tmp/now/\${one%%:*}.json; done
        put_beside copy "" "${databases}" "${places}" && echo "laid:$laid"`);
      return said.filter((line) => !line.startsWith("doing")).map((line) => line.replaceAll(root, ""));
    };
    expect(await put("/etc/dokploy")).toEqual(["/etc/dokploy gets it", "/etc/dokploy/.switchyard-new/compose/photos/files/db gets it", "laid: /etc/dokploy"]);
    expect(await put("")).toEqual(["/etc/dokploy/compose/photos/files/db gets it", "laid: /etc/dokploy/compose/photos/files/db"]);
    // Only its name begins like Dokploy's.
    expect(await put("", "away photos")).toEqual(["/etc/dokploy-disk/db gets it", "/etc/dokploy/compose/photos/files/db gets it", "laid: /etc/dokploy-disk/db /etc/dokploy/compose/photos/files/db"]);
  });

  // On another computer an image may first have to be built, or a disk somewhere else isn't there.
  it("what can't be put back yet has another turn, and doesn't keep the rest from coming back", async () => {
    mkdirSync(path.join(root, "tmp/now"), { recursive: true });
    mkdirSync(path.join(root, "backups/copy/volumes"), { recursive: true });
    for (const name of ["orders", "maps", "dokploy-postgres"]) writeFileSync(path.join(root, `${name}.json`), JSON.stringify({ engine: "postgres", volumes: [{ name: `${name}-data`, at: "/data" }] }));
    const put = async (command: string, volumes: string, databases: string, more = "") => {
      const { said, code } = await ask(yard(), `me=me; img=img; command=${command}; later=; ${more}
        start_server(){ case $1 in *orders*) ;; *) printf 'no such image\\n\\n' >/tmp/words; return 1 ;; esac; }; fill(){ :; }; drop_server(){ :; }
        into(){ case "$1 $2" in far*) echo "no such device" >&2; return 125 ;; full*) echo "no space left" >&2; return 2 ;; *new*) echo "$1 gets it" ;; esac; }
        cp "$ROOT"/*.json /tmp/now/; put_beside copy "${volumes}" "${databases}" "" && complete files && echo "later:$later" && wake -`);
      return { code, said: said.filter((line) => !line.startsWith("doing")) };
    };
    expect(await put("all", "far shop", "orders maps")).toEqual({ code: 0, said: ["orders-data gets it", "shop gets it", "later: maps far", "orders-data gets it", "shop gets it", "changed"] });
    // Nobody waits for its turn a second time.
    const files = '{ say copy c1; say "done" files; } >/tmp/unfinished; ';
    expect(await put("all", "far", "maps", files)).toEqual({ code: 0, said: ["problem\tpart\t\tmaps\tno such image", "problem\tpart\t\tfar\tno such device", "later:", "changed"] });
    expect(readFileSync(path.join(root, "backups/.unfinished"), "utf8")).toContain("problem\tpart\t\tmaps\tno such image\n");
    // Without this one, nothing of the rest is of any use. And with a full disk, not all of the others would fit either.
    expect(await put("all", "", "dokploy-postgres")).toEqual({ code: 1, said: ["failed\tpart\tdokploy-postgres\tno such image"] });
    expect(await put("all", "full", "")).toEqual({ code: 1, said: ["failed\tpart\tfull\tno space left"] });
    // Somebody who wants only this one back hears at once that it didn't work, and nothing has changed.
    expect(await put("one", "", "maps")).toEqual({ code: 1, said: ["failed\tpart\tmaps\tno such image"] });
  });

  it("data without a name goes where it stays, or it is said that it has no place", async () => {
    const [then, today] = ["a".repeat(64), "b".repeat(64)];
    for (const folder of ["backups/copy/volumes", "tmp/now"]) mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, "backups/copy/volumes", `${then}.at`), "shop\t/data\n");
    const [alone, stack] = [{ id: "1", name: `shop.1.${"x".repeat(25)}`, on: true, at: "/data", service: "shop" }, { id: "1", name: "shop", on: true, at: "/data" }];
    const put = async (containers: Yard["containers"]) => (await ask({ containers, services: containers[0]?.service ? { shop: 1 } : {} }, `rm -f /tmp/now/lost; me=me; img=img; into(){ :; }; put_volume(){ echo "$3 gets it"; }; put_beside copy ${then} "" "" && complete && wake`)).said.slice(-2);
    // Compose keeps the container, and what is in it.
    expect(await put([{ ...stack, volumes: [today] }])).toEqual([`${today} gets it`, "changed"]);
    expect(await put([{ ...alone, volumes: ["shop-data"] }])).toEqual(["shop-data gets it", "changed"]);
    // Swarm makes a new one at each start.
    expect(await put([{ ...alone, volumes: [today] }])).toEqual([`problem\tplace\t\t${then}\t`]);
    expect(await put([])).toEqual([`problem\tplace\t\t${then}\t`]);
    // The same with a database.
    writeFileSync(path.join(root, "server.json"), JSON.stringify({ volumes: [{ name: today, at: "/data" }] }));
    expect((await ask({ containers: [{ ...alone, volumes: [today] }], services: { shop: 1 } }, 'me=me; img=img; cp "$ROOT/server.json" /tmp/now/shop.json; put_beside copy "" shop ""')).said).toEqual(["problem\tplace\t\tshop\t"]);
    // Its container keeps its files in no storage at all anymore.
    writeFileSync(path.join(root, "server.json"), JSON.stringify({ volumes: [] }));
    expect((await ask({ containers: [], services: {} }, 'me=me; img=img; rm /tmp/now/lost; cp "$ROOT/server.json" /tmp/now/shop.json; put_beside copy "" shop ""')).said).toEqual(["problem\tplace\t\tshop\t"]);
  });
});

describe.skipIf(process.platform !== "linux")("what is written down while everything is put back", () => {
  const file = () => path.join(root, "backups/.unfinished");
  const begin = '{ say copy c1; say before c0; say app shop compose 1 Shop Home; } >/tmp/unfinished; mark since 5; ';

  it("says what is done and what went wrong at last, for everybody who comes later", async () => {
    const { said } = await shell(`${begin} mark "done" files; mark "done" app:shop; mark failed half "no room"; mark go 7; mark failed cut; rm /tmp/unfinished
      finished files; cp /backups/.unfinished /tmp/unfinished; finished files && finished app:shop && ! finished later && say_unfinished`);
    expect(said).toEqual(["unfinished\tc1\tc0\t5\tfiles,app:shop\tcut"]);
    // What has its turn when all apps are there isn't back before that, and what didn't work isn't at all.
    expect((await shell(`${begin} mark "done" files; mark later maps; mark problem part "" shop-db "no such image"; mark "done" app:maps; say_unfinished; mark "done" later; say_unfinished`)).said)
      .toEqual(["unfinished\tc1\tc0\t5\tfiles,app:maps,not:maps,not:shop-db", "unfinished\tc1\tc0\t5\tfiles,app:maps,later,not:shop-db"]);
    // As long as nothing has gone wrong since somebody said "go on", nothing is said.
    expect((await shell("cp /backups/.unfinished /tmp/unfinished; mark go 8; say_unfinished")).said).toEqual(["unfinished\tc1\tc0\t5\tfiles,app:maps,later,not:shop-db"]);
  });

  it("is gone when all of it is done, or when nothing had changed yet", async () => {
    await shell(`${begin} mark "done" files; forget_unchanged`);
    expect(existsSync(file())).toBe(true);
    await shell("cp /backups/.unfinished /tmp/unfinished; forget");
    expect(existsSync(file())).toBe(false);
    await shell(`${begin} forget_unchanged`);
    expect(existsSync(file())).toBe(false);
    // Nothing is written down for a few apps.
    expect((await shell('mark "done" files; say_unfinished; give_up half')).said).toEqual(["failed\thalf"]);
    expect(existsSync(file())).toBe(false);
  });

  it("protects both of its copies", async () => {
    const [newest, chosen, before] = [copy(name(1)), copy(name(8)), copy(name(9), { reason: "before" })];
    copy(name(2));
    for (const day of [0.1, 0.2, 0.3]) copy(name(day), { reason: "before" });
    await shell(`{ say copy ${chosen}; say before ${before}; } >/tmp/unfinished; prune 1 ""`);
    expect(left()).toEqual(expect.arrayContaining([newest, chosen, before]));
    expect(left()).toHaveLength(6);
  });
});

/**
 * Puts everything back, with nothing but its order for real. `psql`: what Dokploy's database says to `$*`, in the words of a "case".
 * There is a file "back" as soon as it is the one from the copy.
 */
async function putAll(apps: string, psql: string, more = "") {
  const dir = path.join(root, "backups", copy("c1"));
  for (const folder of ["rebuild", "secrets", "databases", "volumes"]) mkdirSync(path.join(dir, folder), { recursive: true });
  for (const name of ["services", "containers"]) writeFileSync(path.join(dir, `rebuild/${name}.json`), "[]");
  writeFileSync(path.join(dir, "parts.tsv"), "dokploy\tdokploy\tdokploy\t5\tpostgres\n");
  writeFileSync(path.join(dir, "apps.tsv"), apps);
  writeFileSync(path.join(dir, "databases/dokploy-postgres.json"), JSON.stringify({ volumes: [{ name: "dokploy-db", at: "/data" }] }));
  writeFileSync(path.join(dir, "secrets/switchyard-key"), "key");
  const { said, code } = await shell(`me=me; img=img; command=all; sums(){ :; }; server_now(){ cp "$dir/databases/$2.json" /tmp/now/; }; put_beside(){ :; }; still_off(){ :; }; complete(){ mark "done" files; }; wake(){ :; }
    make_again(){ touch "$ROOT/back"; }; healthy(){ :; }; running(){ echo db; }; ask_dokploy(){ echo "$*" >>"$ROOT/words"; }; ${more} all c1`, `echo "$*" >>"$ROOT/words"
    silent(){ echo >>"$ROOT/$1"; [ "$(wc -l <"$ROOT/$1")" -gt $2 ] || { echo "the database system is starting up" >&2; exit 2; }; }
    case "$*" in info*) echo active ;; *psql*) case "$*" in ${psql} esac ;; esac`);
  const words = readFileSync(path.join(root, "words"), "utf8").split("\n");
  return { code, words, said: said.filter((line) => /^(newer|idle|problem|doing\tapp|failed)/.test(line)), deleted: words.filter((line) => /^(service|stack) rm/.test(line)) };
}
const again = () => { rmSync(root, { recursive: true }); mkdirSync(path.join(root, "backups"), { recursive: true }); };

// Newer than the copy, and so deleted, is what Dokploy knew before and doesn't know afterwards.
describe.skipIf(process.platform !== "linux")("which apps are newer than the copy", () => {
  /** Before: two apps. In the copy: one of them. Its database doesn't answer to the first `silent` questions after that. */
  const all = (silent: number) => putAll("shop\tcompose\t1\tShop\tHome\ton\n", `*) [ ! -e "$ROOT/back" ] || silent asked ${silent}; case "$*" in *relkind*) echo application compose postgres ;; *"status from"*) echo done ;;
    *'"compose"'*) printf 'shop\tcompose\t1\tShop\tHome\n'; [ -e "$ROOT/back" ] || printf 'later\tcompose\t2\tLater\tHome\n' ;; esac ;;`);
  const right = { code: 0, said: ["newer\tlater\tLater", "doing\tapp\tshop\tShop"], deleted: ["service rm later", "stack rm later"] };

  it("only those that aren't in it", async () => { expect(await all(0)).toMatchObject(right); });

  it("no answer isn't taken for an empty list, or all of them would be deleted", async () => {
    for (const silent of [1, 3, 12]) { again(); expect({ silent, ...await all(silent) }).toMatchObject({ silent, ...right }); }
  });
});

describe.skipIf(process.platform !== "linux")("starting the apps of a copy", () => {
  it("one that was just being built was on, although Dokploy calls it idle afterwards", async () => {
    // Dokploy sets both back at its start, and also after a power cut in the middle of this.
    const psql = `*relkind*) echo application compose ;; *'"compose" s'*) printf 'shop\tcompose\t1\tShop\tHome\nmuseum\tcompose\t2\tMuseum\tHome\nshop-2\tcompose\t3\tShop 2\tHome\n' ;; *"status from"*) echo done ;; *composeStatus*) echo idle ;;`;
    const { said } = await putAll("shop\tcompose\t1\tShop\tHome\ton\nmuseum\tcompose\t2\tMuseum\tHome\nshop-2\tcompose\t3\tShop 2\tHome\n", psql);
    expect(said).toEqual(["doing\tapp\tshop\tShop", "idle\tmuseum\tMuseum", "idle\tshop-2\tShop 2"]);
  });

  it("waits until this one is built, not an earlier one, and doesn't take silence for an end", async () => {
    // The answers one after the other: nothing has begun yet, nobody answers, it is being built, it is done.
    const build = (end: string) => `*relkind*) echo application compose ;; *'"application" s'*) printf 'blog\tapplication\t7\tBlog\tHome\n' ;; *string_agg*) echo "'d1','d2'" ;; *applicationStatus*) echo done ;;
      *"not in ('d1','d2')"*) echo >>"$ROOT/looks"; case $(wc -l <"$ROOT/looks") in [1-3]) ;; [45]) echo "the database system is starting up" >&2; exit 2 ;; 6) ;; *) echo ${end} ;; esac ;;`;
    expect((await putAll("blog\tapplication\t7\tBlog\tHome\ton\n", build("done"))).said).toEqual(["doing\tapp\tblog\tBlog"]);
    expect(readFileSync(path.join(root, "looks"), "utf8")).toHaveLength(7);
    again();
    expect((await putAll("blog\tapplication\t7\tBlog\tHome\ton\n", build("error"))).said).toEqual(["doing\tapp\tblog\tBlog", "problem\tapp\tblog\tBlog\t"]);
  });
});

describe.skipIf(process.platform !== "linux")("what is in a copy of everything", () => {
  /** Makes one, with nothing but Dokploy in it. `docker`: what else it says. */
  async function make(docker = "", more = "") {
    mkdirSync(path.join(root, "bin"), { recursive: true }); mkdirSync(path.join(root, "etc/dokploy"), { recursive: true });
    writeFileSync(path.join(root, "bin/curl"), "#!/bin/bash\necho '{ \"Volumes\": [] }'\n", { mode: 0o755 });
    writeFileSync(path.join(root, "README.txt"), "");
    const { said } = await shell(`self="$ROOT/README.txt"; me=me; img=img; running(){ echo "$1"; }; describe(){ echo '{ "volumes": [] }'; }; dump(){ :; }; own_containers(){ :; }; copy_volume(){ :; }; test_copy(){ :; }; prune(){ :; }; guard(){ :; }; ${more} make`,
      `case "$*" in ${docker} *relkind*) echo application compose ;; *'"compose" s'*) printf 'shop\tcompose\t1\tShop\tHome\nblog\tcompose\t2\tBlog\tHome\nblog-2\tcompose\t3\tBlog 2\tHome\n' ;;
        *"SecretID}} {{.SecretName"*) echo "id7 auth /run/secrets/auth" ;; "service ls -q") ;; "service ls --format {{.Name}}") echo dokploy ;; "service inspect dokploy") printf '[{ "Spec": {\n"Name": "dokploy",\n"SecretID": "id7" } }]\n' ;;
        "exec dokploy sh -c cd /run/secrets"*) printf secret ;; esac`);
    const id = left()[0];
    const read = (file: string) => readFileSync(path.join(root, "backups", id, file), "utf8");
    return { id, missing: said.filter((line) => line.startsWith("problem")), secret: read("secrets/auth"), apps: read("apps.tsv").trim().split("\n"), parts: read("parts.tsv"), files: readdirSync(path.join(root, "backups", id)) };
  }
  const away = '"exec dokploy sh -c cd /run/secrets"*) echo "No such container" >&2; exit 1 ;;';
  const lacks = ["problem\tfiles\t\tdokploy-secrets\tDokploy wasn't running."];

  it("which apps were on, as Docker sees it", async () => {
    const on = `who(){ printf '1\trunning\tblog-2\tblog-2-web-1\t\n'; };`;
    expect((await make("", on)).apps).toEqual(["shop\tcompose\t1\tShop\tHome", "blog\tcompose\t2\tBlog\tHome", "blog-2\tcompose\t3\tBlog 2\tHome\ton"]);
    again();
    // A part of a stack that crashes has no container right now. The other one was switched off.
    const { apps } = await make("*Replicas*) printf 'dokploy 1/1\\nshop_web 0/1\\nblog_web 0/0\\n' ;;");
    expect(apps).toEqual(["shop\tcompose\t1\tShop\tHome\ton", "blog\tcompose\t2\tBlog\tHome", "blog-2\tcompose\t3\tBlog 2\tHome"]);
  });

  it("nothing of Dokploy's folder if it couldn't be copied to its end", async () => {
    const { missing, parts, files } = await make("", `copy_volume(){ echo half >"$part/etc-dokploy.1.tar"; echo "It broke." >/tmp/words; return 1; };`);
    expect(missing).toEqual([`problem\tfiles\tdokploy\t${root}/etc/dokploy\tIt broke.`]);
    expect(parts).not.toMatch(/^files/m);
    expect(files.filter((file) => file.startsWith("etc-dokploy"))).toEqual([]);
  });

  it("Dokploy's secrets, or those of an earlier copy while it doesn't run, or it isn't complete", async () => {
    expect(await make()).toMatchObject({ missing: [], secret: "secret" });
    again();
    expect(await make(away)).toMatchObject({ missing: lacks, secret: "" });
    const earlier = (day: number, id: string, text: string) => {
      const dir = path.join(root, "backups", copy(name(day)));
      for (const folder of ["secrets", "rebuild"]) mkdirSync(path.join(dir, folder));
      writeFileSync(path.join(dir, "secrets/auth"), text); writeFileSync(path.join(dir, "rebuild/services.json"), `"SecretID": "${id}"`);
    };
    // Neither one of another Dokploy, nor one that hadn't any itself.
    again(); earlier(1, "id6", "another"); earlier(2, "id7", "");
    expect(await make(away)).toMatchObject({ missing: lacks, secret: "" });
    again(); earlier(1, "id6", "another"); earlier(2, "id7", ""); earlier(3, "id7", "the same");
    expect(await make(away)).toMatchObject({ missing: [], secret: "the same" });
    // On this computer they are still there, and nobody is kept from putting something back.
    again();
    expect(await make(away, "REASON=before;")).toMatchObject({ missing: [] });
  });
});

describe.skipIf(process.platform !== "linux")("what apps have in folders beside their compose files", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const own = (...names: string[]) => path.join(root, "etc/dokploy", ...names);
  const write = (file: string, text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
  /** Two apps: one has its data in there, one doesn't. While a round is made, `meanwhile` happens, unless the app stands still. */
  const docker = (meanwhile: string, starts = "then") => `echo "$*" | cut -c1-400 >>"$ROOT/words"; case "$1 $2" in "ps -q") echo c1; echo c2 ;; "pause c1") touch "$ROOT/still" ;; "unpause c1") rm "$ROOT/still" ;;
    "run -d") rm -f "$ROOT/tmp/seen"; for word; do case $word in switchyard.wakes=*) echo "\${word#*=}" >"$ROOT/list" ;; esac; done ;; "inspect -f") case "$3" in *Mounts*) printf '%s\tc1\n/srv\tc2\n' "$ROOT/etc/dokploy/compose/shop/files/data" ;; *StartedAt*) echo "c1 ${starts} /shop" ;; *wakes*) cat "$ROOT/list" ;; esac ;;
    "exec switchyard-backup-copy") shift 2; script=\${3//\/v/$ROOT/etc/dokploy}; shift 3; bash -c "$script" "$@"; code=$?; cd "$ROOT/etc/dokploy"; [ -e "$ROOT/still" ] || { ${meanwhile}; }; exit $code ;; esac`;
  const copyIt = 'me=me; img=img; part=/backups/c1; mkdir -p "$part"; copy_volume /etc/dokploy && echo copied';
  const unpack = () => { const to = path.join(root, "there"); mkdirSync(to); for (const round of [1, 2]) execFileSync("tar", ["-C", to, "-g", "/dev/null", "-xf", path.join(root, `backups/c1/etc-dokploy.${round}.tar`)]); return to; };
  beforeEach(() => {
    write(own("compose/shop/files/data/orders.txt"), "1"); write(own("compose/shop/files/data/old.txt"), "old");
    write(own("compose/shop/code/docker-compose.yml"), "services"); write(own("applications/blog/code/.git/HEAD"), "main"); write(own("logs/shop/one.log"), "much");
  });

  it("are as they are at one moment, for which only that app stands still", async () => {
    // It writes all the time.
    expect((await shell(copyIt, docker("echo 2 >>compose/shop/files/data/orders.txt; rm -f compose/shop/files/data/old.txt; echo new >compose/shop/files/new.txt"))).said).toEqual(["copied"]);
    const there = unpack(), files = readdirSync(there, { recursive: true }).filter((name) => !statSync(path.join(there, String(name))).isDirectory()).map(String).sort();
    expect(files).toEqual(["compose/shop/code/docker-compose.yml", "compose/shop/files/data/orders.txt", "compose/shop/files/new.txt"]);
    expect(readFileSync(path.join(there, "compose/shop/files/data/orders.txt"), "utf8")).toBe("12\n");
    expect(readFileSync(path.join(root, "list"), "utf8")).toBe("frozen:c1 \n");
    expect(readFileSync(path.join(root, "words"), "utf8").match(/^(un)?pause .*$/gm)).toEqual(["pause c1", "unpause c1"]);
  });

  it("are copied as well as it goes if an app starts again and again", async () => {
    const { said } = await shell(`${copyIt}; grep -c etc-dokploy "$part/SHA256SUMS"`, docker("true", "$(date +%N)"));
    expect(said).toEqual(["copied", "2"]);
    expect(readFileSync(path.join(root, "words"), "utf8")).not.toMatch(/^(stop|service)/m);
  });

  it("are copied while the app goes on if it would have to stand still for too long", async () => {
    const slow = docker("true").replace('"exec switchyard-backup-copy")', '"exec switchyard-backup-copy") [ ! -e "$ROOT/still" ] || exit 124;');
    expect((await shell(`${copyIt}; grep -c etc-dokploy "$part/SHA256SUMS"`, slow)).said).toEqual(["copied", "2"]);
    expect(existsSync(path.join(root, "still"))).toBe(false);
    expect(readFileSync(path.join(unpack(), "compose/shop/files/data/old.txt"), "utf8")).toBe("old");
  });

  it("are opened in the test, but not what lies in somebody's code", async () => {
    const spoil = (file: string) => { write(file, ""); const db = new DatabaseSync(file); db.exec("CREATE TABLE a (b)"); for (let i = 0; i < 200; i++) db.exec(`INSERT INTO a VALUES ('${"x".repeat(500)}')`); db.close(); const all = readFileSync(file); all.fill(0x5a, 8192, 20_000); writeFileSync(file, all); };
    const test = async () => {
      await shell(copyIt, docker("true"));
      writeFileSync(path.join(root, "backups/c1/parts.tsv"), "files\tdokploy\t/etc/dokploy\t5\t\n".replace("/etc/dokploy", own()));
      return (await shell("test_copy c1")).said.at(-1)?.split("\t").slice(0, 6);
    };
    spoil(own("applications/blog/code/broken.db"));
    const good = new DatabaseSync(own("compose/shop/files/data/good.db")); good.exec("CREATE TABLE a (b)"); good.close();
    expect(await test()).toEqual(["tested", "ok", "0", "0", "1", ""]);
    expect((await run(root, "test_copy c1", { availableBytes: 5_000_000_000 })).said.at(-1)).toBe("tested\tskipped\t0\t0\t0\t\troom");
    rmSync(path.join(root, "backups/c1"), { recursive: true });
    spoil(own("compose/shop/files/data/notes.db"));
    expect(await test()).toEqual(["tested", "failed", "0", "0", "0", "shop"]);
  });

  it("nothing changes if a copy hasn't got them", async () => {
    copy("c1");
    expect((await shell('me=me; img=img; command=all; switch_off(){ :; }; into(){ echo "$1 changes"; }; put_beside c1 "" "" /etc/dokploy', "true")).said).toEqual([expect.stringMatching(/^failed\tpart\t.*etc.dokploy\t/)]);
  });
});

describe.skipIf(process.platform !== "linux")("only Switchyard's own notes", () => {
  it("can be put back with exactly the reserve left, but not one byte less", async () => {
    const volumes = path.join(root, "backups", copy("c1"), "volumes");
    mkdirSync(volumes);
    writeFileSync(path.join(volumes, "switchyard-data.1.tar"), "notes");
    const check = (availableBytes: number) => run(root, 'room_for c1 switchyard-data ""; echo fits', { availableBytes });
    expect(await check(5_000_000_004)).toEqual({ code: 1, said: ["failed\troom\t5\t5000000004\t5000000000"], complaints: "" });
    expect(await check(5_000_000_005)).toEqual({ code: 0, said: ["fits"], complaints: "" });
  });

  const folder = () => path.join(root, "volumes/switchyard-data");
  const local = 'into(){ local words=${2//\\/to/$ROOT/volumes/$1}; shift 2; while [ $# != 0 ]; do export "$2"; shift 2; done; bash -c "set -eo pipefail; new=$ROOT/volumes/switchyard-data/.switchyard-new; $words"; }; remember(){ echo "$1" >"$ROOT/list"; }; complete(){ :; }; still_off(){ :; }';
  const files = () => Object.fromEntries(readdirSync(folder()).sort().filter((one) => !one.startsWith("added")).map((one) => [one.replace(/\d{4}-[\dTZ-]+Z/, "DATE"), readFileSync(path.join(folder(), one), "utf8")]));

  it("come back, and everything else stays: the damaged ones with their date, and what lies beside them", async () => {
    const dir = path.join(root, "backups", copy("c1")), then = path.join(root, "then");
    for (const one of [path.join(dir, "volumes"), then, path.join(folder(), "added")]) mkdirSync(one, { recursive: true });
    writeFileSync(path.join(then, "switchyard.db"), "good"); writeFileSync(path.join(then, "key"), "old key"); writeFileSync(path.join(then, "lost"), "was deleted by mistake");
    for (const [one, text] of Object.entries({ "switchyard.db": "damaged", "switchyard.db-wal": "damaged too", "switchyard.db.damaged-2026-01-02T03-04-05Z": "from earlier", key: "new key", "added/1.png": "picture" })) writeFileSync(path.join(folder(), one), text);
    const words = `me=me; img=img; tar -C "$ROOT/then" --exclude=./switchyard.db -cf /backups/c1/volumes/switchyard-data.1.tar .; tar -C "$ROOT/then" -cf /backups/c1/volumes/switchyard-data.2.tar switchyard.db
      (cd /backups/c1 && sha256sum volumes/* >SHA256SUMS); echo "notes	switchyard	switchyard-data	5" >>/backups/c1/parts.tsv; besides(){ echo switchyard-data; }; noted(){ [ $1 = /complete ]; }; ${local}; `;
    const docker = 'case "$*" in *switchyard.wakes*) cat "$ROOT/list" 2>/dev/null ;; "volume inspect"*) ;; restart*) echo "$*" >>"$ROOT/did" ;; "rm -f switchyard-backup-copy") rm -f "$ROOT/list" ;; esac';
    const first = await shell(`${words} notes c1; notes c1`, docker);
    expect(first).toMatchObject({ code: 0, complaints: "" });
    expect(first.said).toEqual(["from\tc1\tswitchyard", "testing\tfiles\t\t", "doing\tvolume\t\tswitchyard-data", "changed", "doing\tswitchyard\t\t", "back\tswitchyard",
      // Cut off after that, it starts once more, and only Switchyard has to start again.
      "from\tc1\tswitchyard", "doing\tswitchyard\t\t", "back\tswitchyard"]);
    expect(files()).toEqual({ "switchyard.db": "good", key: "new key", lost: "was deleted by mistake", "switchyard.db.damaged-DATE": expect.any(String), "switchyard.db.damaged-DATE-wal": "damaged too" });
    expect(readdirSync(folder()).filter((one) => one.startsWith("switchyard.db.damaged") && !one.endsWith("-wal"))).toHaveLength(2);
    expect(readFileSync(path.join(folder(), "added/1.png"), "utf8")).toBe("picture");
    expect(readFileSync(path.join(root, "did"), "utf8")).toBe("restart -t 10 switchyard\n".repeat(2));
  });

  it("don't come from a copy that hasn't any, or in which they are damaged as well", async () => {
    const dir = path.join(root, "backups", copy("c1")), then = path.join(root, "then", "switchyard.db");
    expect((await shell("notes c1")).said).toEqual(["from\tc1\tswitchyard", "failed\tnocopy"]);
    for (const one of [path.dirname(then), path.join(dir, "volumes"), folder()]) mkdirSync(one, { recursive: true });
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite"), db = new DatabaseSync(then);
    db.exec(`CREATE TABLE notes (text); INSERT INTO notes VALUES ('${"x".repeat(50_000)}')`);
    db.close();
    writeFileSync(then, Buffer.concat([readFileSync(then).subarray(0, 4096), Buffer.alloc(4096, 0x5a), readFileSync(then).subarray(8192)]));
    writeFileSync(path.join(folder(), "switchyard.db"), "damaged");
    const { said } = await shell(`me=me; img=img; tar -C "$ROOT/then" -cf /backups/c1/volumes/switchyard-data.1.tar switchyard.db; (cd /backups/c1 && sha256sum volumes/* >SHA256SUMS)
      echo "notes	switchyard	switchyard-data	5" >>/backups/c1/parts.tsv; ${local}; notes c1`);
    expect(said).toEqual(["from\tc1\tswitchyard", "testing\tfiles\t\t", expect.stringMatching(/^failed\tbroken\t.*page 2/)]);
    expect(files()).toEqual({ "switchyard.db": "damaged" });
  });
});

it.skipIf(process.platform !== "linux")("everything that `up` starts beside Dokploy is in a copy, so that a new computer gets it, too", async () => {
  const core = path.join(__dirname, "../../cli/src/core");
  const own = readdirSync(core).flatMap((file) => [...readFileSync(path.join(core, file), "utf8").matchAll(/^export const \w*CONTAINER(?:_NAME)? = "(.+)";$/gm)].map(([, name]) => name));
  expect(own).toContain("switchyard");
  const names = ["dokploy-traefik", ...own];
  expect((await shell("own_containers", `printf '%s\\n' ${names.join(" ")} switchyard-backup switchyard-assistant switchyards shop`)).said).toEqual(names);
});

describe.skipIf(process.platform !== "linux")("what somebody at the terminal reads", () => {
  const read = async (...lines: string[]) => { copy("c1"); writeFileSync(path.join(root, "backups/c1/apps.tsv"), "shop-db\tpostgres\t1\tOrders\tHome\n"); appendFileSync(path.join(root, "backups/c1/parts.tsv"), "database\tswitchyard-metrics\tswitchyard-metrics\t5\tpostgres\n"); return (await shell(`printf '${lines.map((line) => line.replaceAll(" | ", "\\t")).join("\\n")}\\n' | in_words /backups/c1`)).said; };

  it("whose data it is, in the names that somebody knows", async () => {
    expect(await read(...["dokploy-postgres", "shop-db", "switchyard-metrics"].map((part) => `doing | database |  | ${part}`))).toEqual(["Dokploy", "Orders", "Switchyard"].map((name) => `Putting back what ${name} has saved`));
  });

  it("everything is back only if it is", async () => {
    const again = `Open Switchyard, go to Settings, then Backups, and put it back from this copy once more. If this copy is not in the list, click Change and type in ${root}/backups`;
    expect(await read("doing | app | shop | Shop", "back", "open | http://localhost:3001")).toEqual(["Starting Shop", "Everything is back. Open Switchyard at http://localhost:3001"]);
    expect(await read("problem | place |  | shop-db | ", "problem | app | shop | Shop | no such image", "back", "open | ")).toEqual([
      `Not back yet: what Orders has saved. ${again}`, "Shop did not start: no such image",
      "Not everything is back as it was. It says above what is not. To get Switchyard, too, type: npx switchyard-cli up"]);
    expect(await read("problem | part |  | shop-db | no such image", "back", "open | http://localhost:3001")).toEqual([
      `Not back yet: what Orders has saved (no such image). ${again}`,
      "Not everything is back as it was. It says above what is not. Open Switchyard at http://localhost:3001"]);
    expect(await read("failed | cut", "unfinished | c1 |  | 5 | files")).toEqual(["The power went off while everything was being put back. Not everything is back yet."]);
  });
});

/** Starts a server for a dump. `asked`: what Docker was asked for. `gone`: files that aren't on this computer. `stops`: so many servers stop before they answer. */
async function serve(more: object, gone: string[] = [], stops = 0): Promise<{ asked: string[]; code: number; complaints: string }> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; }).on("end", () => {
      asked.push(`${request.method} ${request.url} ${body}`);
      const lacks = gone.find((file) => body.includes(`"${file}"`));
      if (lacks) response.writeHead(400).end(JSON.stringify({ message: `invalid mount config for type "bind": bind source path does not exist: ${lacks}` })); else response.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(path.join(root, "docker.sock"), done));
  writeFileSync(path.join(root, "server.json"), JSON.stringify({
    engine: "postgres", Image: "postgres:16", Entrypoint: ["docker-entrypoint.sh"], Cmd: ["postgres"], Env: [], User: "", WorkingDir: "/", secrets: {}, volumes: [{ name: "orders", at: "/data" }], files: [], ...more,
  }));
  rmSync(path.join(root, "words"), { force: true });
  const { code, complaints } = await shell('run(){ :; }; start_server "$ROOT/server.json"; code=$?; cat /tmp/words >&2; exit $code', `echo "$*" >>"$ROOT/words"; [ "$(grep -c "^rm -fv" "$ROOT/words")" -gt ${stops} ] && runs=true || runs=false
    case $1 in inspect) echo $runs ;; exec) $runs ;; logs) echo "Unable to start server." ;; esac`);
  server.close();
  return { asked, code, complaints };
}

describe("the files that a database needs to start", () => {
  const mounts = (asked: string[]) => { const calls = asked.filter((call) => call.startsWith("POST /containers/create")); return (JSON.parse(calls.at(-1)!.replace(/^\S+ \S+ /, "")).HostConfig.Mounts as { Source: string; Target: string; ReadOnly: boolean }[]).map(({ Source, Target, ReadOnly }) => `${Source} ${Target} ${ReadOnly}`); };
  const [own, other] = ["compose/shop/files/my.cnf", "/srv/My files/two.cnf"];

  it("can only be read, and one that isn't on this computer stays out", async () => {
    const files = [`${root}/etc/dokploy/${own}:/etc/mysql/my.cnf:ro`, `${other}:/etc/mysql/two.cnf:ro`];
    const all = await serve({ files });
    expect({ code: all.code, mounts: mounts(all.asked) }).toEqual({ code: 0, mounts: [`${root}/etc/dokploy/${own} /etc/mysql/my.cnf true`, `${other} /etc/mysql/two.cnf true`] });
    // Asked in this way, Docker says so. Otherwise it would make an empty folder in the place of the file.
    const some = await serve({ files }, [other]);
    expect({ code: some.code, mounts: mounts(some.asked) }).toEqual({ code: 0, mounts: [`${root}/etc/dokploy/${own} /etc/mysql/my.cnf true`] });
  });

  it("are those of the copy as long as they lie beside those of today", async () => {
    const laid = `${root}/etc/dokploy/.switchyard-new`;
    mkdirSync(laid, { recursive: true });
    expect(mounts((await serve({ files: [`${root}/etc/dokploy/${own}:/etc/mysql/my.cnf:ro`, `${other}:/etc/mysql/two.cnf:ro`] })).asked)).toEqual([`${laid}/${own} /etc/mysql/my.cnf true`, `${other} /etc/mysql/two.cnf true`]);
  });

  it("say what is wrong if it is something else", async () => {
    const { code, complaints } = await serve({ Image: "/srv/none" }, ["/srv/none"]);
    expect(code).not.toBe(0);
    expect(complaints).toContain("/srv/none");
  });
});

// MariaDB gives itself 30 seconds for its first start, and a slow disk needs longer. What is there by then has no password yet.
describe("a server that stops during its first start", () => {
  const made = (asked: string[]) => asked.filter((call) => call.startsWith("POST /containers/create"));

  it("begins again with empty files, and not for ever", async () => {
    const slow = await serve({ engine: "mariadb", Cmd: ["mariadbd"] }, [], 2);
    expect({ code: slow.code, made: made(slow.asked).length }).toEqual({ code: 0, made: 3 });
    // Docker would start it again with what is half made.
    expect(made(slow.asked).join()).not.toContain("RestartPolicy");
    const never = await serve({ engine: "mariadb", Cmd: ["mariadbd"] }, [], 99);
    expect(never.code).not.toBe(0);
    expect(made(never.asked)).toHaveLength(3);
    expect(never.complaints).toContain("Unable to start server.");
  });
});

// An image can bring more than one place along, and an owner can keep something else beside a database.
describe("where a database has its files", () => {
  const mount = (at: string, name: string, more = {}) => ({ Type: name.startsWith("/") ? "bind" : "volume", ...(name.startsWith("/") ? { Source: name } : { Name: name, Source: `/var/lib/docker/volumes/${name}/_data` }), Destination: at, ...more });
  const nobody = "a".repeat(64);
  async function described(engine: string, Mounts: object[], Env: string[] = []): Promise<{ volumes: { name: string; at: string }[]; files: string[] }> {
    writeFileSync(path.join(root, "now"), JSON.stringify([{ Id: "c1", Config: { Image: engine, Cmd: [], Env, User: "", WorkingDir: "/" }, Mounts }]));
    return JSON.parse((await shell(`describe c1 ${engine}`, 'cat "$ROOT/now"')).said[0]);
  }

  it("is the innermost storage, and nothing else that it has", async () => {
    const at18 = "/var/lib/postgresql/18/docker";
    expect(await described("postgres", [mount("/var/lib/postgresql", nobody), mount(at18, "notes-data")], [`PGDATA=${at18}`])).toMatchObject({ volumes: [{ name: "notes-data", at: at18 }] });
    expect(await described("postgres", [mount("/var/lib/postgresql/data", "shop"), mount("/exports", "shop-exports")], ["PGDATA=/var/lib/postgresql/data/pgdata"])).toMatchObject({ volumes: [{ name: "shop", at: "/var/lib/postgresql/data" }] });
    expect(await described("postgres", [mount("/var/lib/postgresql/data", nobody)])).toMatchObject({ volumes: [{ name: nobody, at: "/var/lib/postgresql/data" }] });
    expect(await described("mongo", [mount("/data/configdb", nobody), mount("/data/db", "papers-data")])).toMatchObject({ volumes: [{ name: "papers-data", at: "/data/db" }] });
    for (const engine of ["mysql", "mariadb"]) expect(await described(engine, [mount("/etc/mysql/conf.d", "rules"), mount("/var/lib/mysql", "stock")])).toMatchObject({ volumes: [{ name: "stock", at: "/var/lib/mysql" }] });
    // The only part that Postgres can keep somewhere else.
    expect((await described("postgres", [mount("/wal", "shop-wal"), mount("/var/lib/postgresql/data", "shop")], ["POSTGRES_INITDB_WALDIR=/wal"])).volumes.map(({ name }) => name)).toEqual(["shop", "shop-wal"]);
  });

  it("can be a folder, which a server for a dump never gets to see", async () => {
    const mounts = [mount("/var/lib/postgresql/data", "/etc/dokploy/compose/photos/files/db"), mount("/var/lib/postgresql/data/postgresql.conf", "/srv/one.conf"), mount("/etc/postgresql/two.conf", "/srv/two.conf"), mount("/run/docker.sock", "/var/run/docker.sock")];
    expect(await described("postgres", mounts)).toMatchObject({ volumes: [{ name: "/etc/dokploy/compose/photos/files/db", at: "/var/lib/postgresql/data" }], files: ["/srv/two.conf:/etc/postgresql/two.conf:ro"] });
  });

  it("is the only one that doesn't have to be copied as well, unless nobody ever used the other", async () => {
    const [used, unused] = [nobody, "b".repeat(64)];
    for (const folder of ["databases", "volumes", "empty", `${used}/exports`, `${unused}/18/docker`]) mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, "databases/stock.json"), JSON.stringify({ volumes: [{ name: "stock", at: "/var/lib/mysql" }, { name: "/srv/wal", at: "/wal" }] }));
    writeFileSync(path.join(root, used, "exports/2026.csv"), "first");
    const { said } = await shell(`part="$ROOT"; covered=" "; echo "stock	5	stock" >/tmp/volumes; into(){ bash -c "set -eo pipefail; \${2//\/to/$ROOT/$1}"; }
      cover stock; for v in stock /srv/wal rules empty ${used} ${unused}; do needless $v || echo "$v is copied"; done; ls "$ROOT/volumes"; cat /tmp/covered`, 'echo "[]"');
    expect(said).toEqual(["rules is copied", "empty is copied", `${used} is copied`, "stock.json", "5"]);
  });

  it("is nowhere that lasts, or nowhere that can be told apart from other words", async () => {
    expect((await described("postgres", [mount("/exports", "shop")])).volumes).toEqual([]);
    expect((await described("postgres", [mount("/var/lib/postgresql/data", "shop"), { Type: "tmpfs", Source: "", Destination: "/var/lib/postgresql/data/pg" }], ["PGDATA=/var/lib/postgresql/data/pg"])).volumes).toEqual([]);
    expect(await described("mysql", [mount("/var/lib/mysql", "/srv/My photos")])).toMatchObject({ volumes: [], files: [] });
  });
});

// Everybody on this computer can read with which words a program was started, also one inside a container.
describe("passwords", () => {
  const all = () => readFileSync(path.join(root, "words"), "utf8");

  it("are nowhere in the words that start a server for a dump", async () => {
    const { asked, code } = await serve({ Env: ["POSTGRES_PASSWORD=hunter2"] });
    expect(code).toBe(0);
    expect(asked.find((call) => call.startsWith("POST /containers/create"))).toContain("hunter2");
    expect(all()).toContain("pg_isready");
    expect(all()).not.toContain("hunter2");
  });

  it("come from the copy if nobody can look into the database that is there now", async () => {
    const now = [{ Id: "c1", Config: { Image: "postgres:17", Cmd: ["postgres"], Env: ["A=now", "POSTGRES_PASSWORD_FILE=/run/secrets/pw"], User: "", WorkingDir: "/" }, Mounts: [] }];
    writeFileSync(path.join(root, "now"), JSON.stringify(now));
    writeFileSync(path.join(root, "copy.json"), JSON.stringify({ engine: "postgres", Image: "postgres:16", Env: ["A=then"], secrets: { "/run/secrets/pw": "aHVudGVyMg==" } }));
    const words = 'describe c1 postgres "$ROOT/copy.json"';
    const off = JSON.parse((await shell(words, 'case $1 in inspect) cat "$ROOT/now" ;; exec) exit 1 ;; esac')).said[0]);
    expect(off).toMatchObject({ Image: "postgres:17", Env: ["A=now", "POSTGRES_PASSWORD_FILE=/run/secrets/pw"], secrets: { "/run/secrets/pw": "aHVudGVyMg==" } });
    const runs = JSON.parse((await shell(words, 'case $1 in inspect) cat "$ROOT/now" ;; exec) printf new ;; esac')).said[0]);
    expect(runs.secrets).toEqual({ "/run/secrets/pw": Buffer.from("new").toString("base64") });
  });

  it("reach MongoDB's own programs only as an answer to their question", async () => {
    mkdirSync(path.join(root, "bin"));
    for (const name of ["mongodump", "mongorestore", "mongosh"]) writeFileSync(path.join(root, "bin", name), '#!/bin/bash\necho "${0##*/} $*" >>"$ROOT/words"; read -r answer; echo "$answer" >>"$ROOT/answers"; cat >>"$ROOT/rest"\n', { mode: 0o755 });
    // Inside the container: "exec [-i] name words...".
    const inside = 'shift; [ "$1" != -i ] || shift; shift; exec "$@"';
    const words = `part="$ROOT"; mkdir -p "$ROOT/databases"; dump mongo c databases/db; echo everything >"$ROOT/db.mongo.gz"; fill mongo "$ROOT/db"; ask mongo ping; ask mongo count`;
    const { complaints } = await run(root, words, { docker: inside, env: { MONGO_INITDB_ROOT_USERNAME: "root", MONGO_INITDB_ROOT_PASSWORD: "hunter2" } });
    expect(complaints).toBe("");
    expect(all().match(/^\w+/gm)).toEqual(["mongodump", "mongorestore", "mongorestore", "mongosh", "mongosh"]);
    expect(all()).not.toContain("hunter2");
    expect(readFileSync(path.join(root, "answers"), "utf8")).toBe("hunter2\n".repeat(5));
    // What is put back comes after the answer, and is complete.
    expect(readFileSync(path.join(root, "rest"), "utf8")).toBe("everything\n".repeat(2));
  });
});
