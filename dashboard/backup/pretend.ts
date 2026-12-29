/**
 * Runs pieces of backup.sh for a test: with real files in a folder of its own,
 * and a `docker` that only says what the test wants. Never the real one.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";

/** Everything the program can do, without its last part, which starts it. */
const PROGRAM = readFileSync(path.join(__dirname, "backup.sh"), "utf8").split("# ---- the start ---")[0];

export interface Ran { said: string[]; code: number; complaints: string }

/** `docker`: a program in its place. For what asks Docker itself there is a socket: `root`/docker.sock. */
export async function shell(root: string, words: string, { docker = "exit 1", env = {}, availableBytes = 8_000_000_000 }: { docker?: string; env?: Record<string, string>; availableBytes?: number } = {}): Promise<Ran> {
  for (const folder of ["bin", "tmp/now", "backups"]) mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(path.join(root, "bin", "docker"), `#!/bin/bash\n${docker}\n`, { mode: 0o755 });
  writeFileSync(path.join(root, "bin", "sleep"), "#!/bin/bash\nexec /bin/sleep 0.01\n", { mode: 0o755 });
  // A 200 GB disk exercises the real 5 GB reserve regardless of the runner's free space.
  writeFileSync(path.join(root, "bin", "df"), `#!/bin/bash
case "$1 $2" in
  "-B1 --output=avail") echo ${availableBytes} ;;
  "-B1 --output=size") echo 200000000000 ;;
  *) exec /bin/df "$@" ;;
esac
`, { mode: 0o755 });
  const program = `${PROGRAM}\n${words}`.replaceAll("/tmp/", `${root}/tmp/`).replaceAll("/backups", `${root}/backups`).replaceAll("/var/run/docker.sock", `${root}/docker.sock`)
    .replaceAll("/etc/dokploy", `${root}/etc/dokploy`);
  // In a group of its own, so that a test can end all of it at once, as if the power had gone off: kill -9 0.
  const child = spawn("bash", ["-c", program], { detached: true, env: { ...process.env, ...env, ROOT: root, PATH: `${root}/bin:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] });
  let said = "", complaints = "";
  child.stdout.on("data", (part) => { said += part; });
  child.stderr.on("data", (part) => { complaints += part; });
  const code = await new Promise<number>((done) => child.on("close", (value) => done(value ?? -1)));
  return { said: said.split("\n").filter(Boolean), code, complaints };
}

/** What there is in a Docker that remembers who runs. */
export interface Yard {
  containers: { id: string; name: string; on: boolean; rule?: string; volumes: string[]; service?: string; at?: string; /** Swarm has another one in its place, and leaves it alone. */ replaced?: boolean }[];
  /** How many of each should run, or on "every" computer one. */
  services: Record<string, number | "every">;
  /** The list of who has to be woken, and the files beside it. */
  keeper?: { list: string; files: Record<string, string> } | null;
  /** What somebody else starts, right after a call with these words. */
  also?: { after: string; on: string[] }[];
}

const KEEPER = "switchyard-backup-copy";

/** Model the three name filters used by backup.sh. Container names are literal. */
function matchesName(name: string, filter: string): boolean {
  if (filter === "^/?switchyard-(new|before)$") return name === "switchyard-new" || name === "switchyard-before";
  if (filter.startsWith("^/?") && filter.endsWith("$")) return name === filter.slice(3, -1);
  return `/${name}`.includes(filter);
}

/** A Docker like that. `did`: everything that changed, in order. `docker`: the program that asks it. */
export async function dockerWith(root: string, yard: Yard): Promise<{ docker: string; did: string[]; close: () => void }> {
  const did: string[] = [];
  const named = (id: string) => yard.containers.filter((one) => one.id === id || one.name === id);
  const turn = (one: Yard["containers"][0], on: boolean) => { if (one.on !== on) { one.on = on; did.push(`${on ? "on" : "off"} ${one.name}`); } };
  const scale = (name: string, much: number | "every") => { yard.services[name] = much; for (const one of yard.containers) if (one.service === name && !one.replaced) turn(one, much !== 0); };
  const fail = (text: string) => { throw new Error(text); };

  function answer(words: string[]): string | Buffer | void {
    const [what, second = ""] = words, last = words.at(-1) ?? "";
    const filter = (key: string) => words.flatMap((word, i) => (words[i - 1] === "-f" && word.startsWith(`${key}=`) ? [word.slice(key.length + 1)] : []));
    const names = words.slice(words.indexOf("-f") + 2), format = words[words.indexOf("-f") + 1] ?? "";
    const lines = (all: string[]) => all.map((one) => `${one}\n`).join("");
    switch (what === "service" ? `service ${second}` : what) {
      case "ps": {
        const volumes = filter("volume"), service = filter("label").find((one) => one.startsWith("com.docker.swarm.service.name="))?.split("=")[1], [name] = filter("name");
        return lines(yard.containers.filter((one) => (one.on || second === "-aq" || words.includes("-a")) && (!volumes.length || one.volumes.some((volume) => volumes.includes(volume)))
          && (!service || one.service === service) && (!name || matchesName(one.name, name))).map(({ id }) => id));
      }
      case "inspect": {
        if (names[0] === KEEPER) return yard.keeper ? `${yard.keeper.list}\n` : fail("No such object");
        return lines(names.flatMap(named).map((one) => format.includes("com.docker") ? [one.id, one.on ? "running" : "exited", one.name, one.service ?? "", "", one.service ? "" : "app"].join("\t")
          : format.includes("range .Mounts") && format.includes("$id") ? one.volumes.map((volume) => `${volume}\t${one.id}`).join("\n")
          : format.startsWith("stopped:") ? `stopped:${one.id}=${one.rule ?? "no"}` : format.includes("StartedAt") ? `${one.id} then /${one.name}` : `${one.at}\t${one.volumes[0]}`));
      }
      case "service ls": return lines(Object.keys(yard.services));
      case "service ps": return yard.services[last] ? "Running 1 second ago\n" : "";
      case "service scale": return yard.services[last.split("=")[0]] === "every" ? fail("scale can only be used with replicated or replicated-job mode") : scale(last.split("=")[0], Number(last.split("=")[1]));
      case "service update": return scale(last, words.includes("--constraint-rm") ? "every" : 0);
      case "service inspect":
        if (format.includes("Mounts")) return lines(names.flatMap((name) => (yard.containers.find((one) => one.service === name)?.volumes ?? []).map((volume) => `${volume}\t${name}`)));
        return names[0] in yard.services ? `${yard.services[names[0]]}\n` : fail("no such service");
      case "update": return void named(last).forEach((one) => { one.rule = words[2]; });
      case "start": return named(last).forEach((one) => turn(one, true));
      case "stop": return words.flatMap(named).forEach((one) => turn(one, false));
      case "run": yard.keeper = { list: words.find((word) => word.startsWith("switchyard.wakes="))!.slice("switchyard.wakes=".length), files: {} }; return;
      case "rm": if (last === KEEPER && yard.keeper) { yard.keeper = null; did.push("nobody waits anymore"); } return;
      case "exec": Object.assign(yard.keeper!.files, { "/complete": words.at(-2), "/laid": last }); return;
      case "cp": {
        const [from, to] = words.slice(-2), file = (to === "-" ? from : to).split(":")[1];
        if (to !== "-") { yard.keeper!.files[file] = readFileSync(from, "utf8"); return; }
        if (!yard.keeper) return fail("No such container");
        if (!(file in yard.keeper.files)) return fail(`Could not find the file ${file} in container ${KEEPER}`);
        writeFileSync(path.join(root, "out"), yard.keeper.files[file]);
        return execFileSync("tar", ["-C", root, "-cf", "-", "out"]);
      }
    }
  }

  const server = createServer((socket) => {
    let asked = "";
    socket.on("error", () => {}).on("data", (part) => {
      asked += part;
      const [count, ...words] = asked.split("\0").slice(0, -1);
      if (count === undefined || words.length < Number(count)) return;
      try { const text = answer(words) ?? ""; socket.write("0\n"); socket.end(text); } catch (error) { socket.end(`1\n${(error as Error).message}\n`); }
      const next = yard.also?.findIndex(({ after }) => words.join(" ").includes(after)) ?? -1;
      if (next >= 0) for (const one of yard.also!.splice(next, 1)[0].on.flatMap(named)) if (one.service) scale(one.service, 1); else turn(one, true);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    did, close: () => { server.close(); },
    docker: `exec 3<>/dev/tcp/127.0.0.1/${(server.address() as AddressInfo).port}; printf '%s\\0' $# "$@" >&3; read -r code <&3; [ "$code" = 0 ] && exec cat <&3; cat <&3 >&2; exit 1`,
  };
}
