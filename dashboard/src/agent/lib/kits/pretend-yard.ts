/**
 * A Dokploy and a Docker that keep what they are told, for the tests of the
 * kits. What is started in them are the stand-ins from door/pretend.ts, and the
 * program that sets them up is the real one.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { load } from "js-yaml";
import { vi } from "vitest";
import { pretendHomeAssistant, pretendJellyfin, pretendPaperless, type Pretend } from "../../../../door/pretend";

interface App { id: string; kind: "compose"; name: string; appName: string; projectId: string; projectName: string; environmentId: string; composeFile: string; composeType: string; env: string; status: string; domains: { host: string; https: boolean; port: number; serviceName: string }[] }
interface Project { projectId: string; name: string; environments: { environmentId: string; name: string; isDefault: boolean }[] }
interface PretendBox { name: string; networks: string[]; folders?: { from: string }[] }
type Service = keyof typeof MAKE;

const MAKE = {
  jellyfin: () => pretendJellyfin(),
  "home-assistant": () => pretendHomeAssistant(),
  paperless: (env: Record<string, string>) => pretendPaperless({ password: env.OWNER_PASSWORD }),
};

const fresh = () => ({
  apps: [] as App[], projects: [] as Project[], calls: [] as string[], images: new Set(["node:22-alpine"]), volumes: new Set<string>(), fetched: [] as string[], boxes: [] as PretendBox[],
  /** What the program was given, without the address that a test has to change. */
  given: [] as Record<string, unknown>[],
  /** Where the films from the browser go. */
  disk: "",
  /** Override available bytes only inside the film-upload test process. */
  filmFreeBytes: undefined as number | undefined,
  /** What the next deployment says when it fails. */
  failWith: "" as string, page: { ok: true, state: "opens", words: "opens" }, addressed: new Set<string>(),
  /** Runs before a step, with its name. A test can stop the work here. */
  before: (() => {}) as (step: string) => void,
});

export const yard = fresh();
/** The apps that run, by the volume that keeps their data. */
export const running = new Map<string, Pretend>();
export const reset = async () => { Object.assign(yard, fresh()); await Promise.all([...running.values()].map((one) => one.stop())); running.clear(); };

let last = 0;
const id = (kind: string) => `${kind}${++last}`;
const appOf = (composeId: string) => { const app = yard.apps.find((one) => one.id === composeId); if (!app) throw new Error("no such app"); return app; };
const did = (text: string) => { yard.calls.push(text); yard.before(text); };
type File = { services: Record<string, { ports?: string[]; volumes: unknown[] }>; volumes: Record<string, { name: string }> };
const envOf = ({ env }: App) => Object.fromEntries(env.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), JSON.parse(line.slice(line.indexOf("=") + 1)) as string]));

const deployments = new Map<string, { deploymentId: string; status: string }[]>();
async function deploy(composeId: string) {
  const app = appOf(composeId);
  const file = load(app.composeFile) as File;
  const [service] = Object.keys(file.services) as Service[];
  did(`deploy ${app.name}${app.domains.length ? " with its address" : ""}${file.services[service].ports ? " and its door" : ""}`);
  const failed = yard.failWith;
  yard.failWith = "";
  if (!failed) {
    const [volume, ...others] = Object.values(file.volumes).map(({ name }) => name);
    for (const one of [volume, ...others]) yard.volumes.add(one);
    if (!running.has(volume)) running.set(volume, await MAKE[service](envOf(app)));
    app.status = "done";
  }
  deployments.set(composeId, [...deployments.get(composeId) ?? [], { deploymentId: failed ? `failed: ${failed}` : id("d"), status: failed ? "error" : "done" }]);
}

export const dokploy = {
  withSystemSession: <T>(work: () => T) => work(),
  loadWorkspace: async () => structuredClone({ services: yard.apps, projects: yard.projects }),
  request: async (path: string, { body = {} }: { body?: Record<string, string | boolean> } = {}) => {
    const asked = new URL(path, "http://dokploy");
    if (path === "project.create") {
      const project = { projectId: id("p"), name: String(body.name), environments: [{ environmentId: id("e"), name: "production", isDefault: true }] };
      did(`project ${project.name}`);
      yard.projects.push(project);
      return { project, environment: project.environments[0] };
    }
    if (path === "compose.delete") {
      const app = appOf(String(body.composeId));
      did(`delete ${app.name}${body.deleteVolumes ? " with its data" : ""}`);
      yard.apps = yard.apps.filter((one) => one !== app);
      return null;
    }
    if (asked.pathname === "/deployment.allByType") return [...deployments.get(asked.searchParams.get("id")!) ?? []].reverse();
    if (asked.pathname === "/compose.one") return structuredClone(appOf(asked.searchParams.get("composeId")!));
    throw new Error(`nobody pretends ${path}`);
  },
  createCompose: async (name: string, environmentId: string, composeFile: string) => {
    did(`app ${name}`);
    const project = yard.projects.find(({ environments }) => environments.some((one) => one.environmentId === environmentId))!;
    const app: App = { id: id("c"), kind: "compose", name, appName: `${name.toLowerCase().replace(/ /g, "-")}-x1`, projectId: project.projectId, projectName: project.name, environmentId, composeFile, composeType: "docker-compose", env: "", status: "idle", domains: [] };
    yard.apps.push(app);
    return app.id;
  },
  updateComposeFile: async (composeId: string, file: string) => { appOf(composeId).composeFile = file; },
  saveComposeEnvironment: async (composeId: string, env: string) => { appOf(composeId).env = env; },
  composeAction: async (composeId: string, action: string) => { if (action === "deploy") await deploy(composeId); else did(`${action} ${appOf(composeId).name}`); },
  createComposeDomain: async (composeId: string, serviceName: string, host: string, port: number, { https }: { https: boolean }) => { did(`address ${host}`); appOf(composeId).domains.push({ host, https, port, serviceName }); },
  readDeploymentLogs: async (deploymentId: string) => deploymentId.replace(/^failed: /, ""),
  removeProject: async (projectId: string) => { did("remove the project"); yard.projects = yard.projects.filter((one) => one.projectId !== projectId); },
  generateHostFor: async (name: string) => ({ host: `${name}.localhost`, https: false, certificateType: "none" }),
};

// Docker Desktop translates these bind sources before the child program sees them.
const localFolder = (from: string) => process.platform === "win32" ? from.replace(/^\/run\/desktop\/mnt\/host\/([a-z])\//, "$1:/") : from;

export const containers = {
  CORE_NETWORK: "switchyard-core",
  ensureCoreNetwork: async () => {},
  ownContainer: async () => null,
  hasImage: async (image: string) => yard.images.has(image),
  ensureImage: async (image: string, note?: (text: string, progress: null, bytes?: number) => void) => {
    if (yard.images.has(image)) return;
    did(`fetch ${image}`);
    note?.("100 MB of 200 MB", null, 100 * 1024 ** 2);
    yard.before("half of it is here");
    yard.images.add(image);
  },
  ensureBox: async (box: PretendBox) => {
    if (box.folders?.some(({ from }) => !existsSync(localFolder(from)))) throw new Error(`invalid mount config: bind source path does not exist: ${box.folders[0].from}`);
    yard.boxes = [...yard.boxes.filter(({ name }) => name !== box.name), box];
    return "created";
  },
  removeBox: async (name: string) => { yard.boxes = yard.boxes.filter((one) => one.name !== name); },
  removeVolume: async (name: string) => { did(`delete ${name}`); yard.volumes.delete(name); await running.get(name)?.stop(); running.delete(name); },
  runInBox: (box: string, command: string[], { input, onLine, signal }: { input: Buffer; onLine?: (line: string) => void; signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const end = input.indexOf(10);
    const wishes = JSON.parse(input.subarray(0, end < 0 ? undefined : end).toString()) as { at: string; do: string; root?: string };
    const volume = { films: "switchyard-films-config", lights: "switchyard-lights-config", papers: "switchyard-papers-data" }[wishes.do];
    if (wishes.root) wishes.root = localFolder(yard.boxes.find(({ name }) => name === box)!.folders?.[0].from ?? yard.disk);
    else {
      did(`set up ${wishes.do}`);
      yard.given.push(wishes);
    }
    const args = command.slice(1);
    let env: NodeJS.ProcessEnv | undefined;
    if (wishes.do === "piece" && yard.filmFreeBytes !== undefined) {
      // The film program keeps its real file I/O. Supply only the free-space count as data.
      if (!Number.isSafeInteger(yard.filmFreeBytes) || yard.filmFreeBytes < 0) throw new Error("Invalid test disk size");
      env = { ...process.env, SWITCHYARD_TEST_FILM_FREE_BYTES: String(yard.filmFreeBytes) };
      const fixture = [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const free = Number(process.env.SWITCHYARD_TEST_FILM_FREE_BYTES);',
        'fs.statfsSync = () => ({ bavail: free, bsize: 1 });',
        'syncBuiltinESMExports();',
      ].join("\n");
      args.unshift("--import", `data:text/javascript,${encodeURIComponent(fixture)}`);
    }
    signal?.throwIfAborted();
    const child = spawn(process.execPath, args, { signal, env });
    let out = "";
    child.on("error", reject);
    // A cancelled setup can close the pipe before the child's input is flushed.
    child.stdin.on("error", reject);
    child.stdout.on("data", (part: Buffer) => { out += part; for (const line of part.toString().split("\n").filter(Boolean)) onLine?.(line); });
    child.on("close", (code) => resolve({ code, out, err: "", bytes: Buffer.from(out) }));
    child.stdin.write(`${JSON.stringify({ ...wishes, at: volume ? running.get(volume)!.at : wishes.at })}\n`);
    child.stdin.end(end < 0 ? "" : input.subarray(end + 1));
  }),
};

export const machine = {
  hasData: async (part: string) => [...yard.volumes].some((name) => name.startsWith(`switchyard-${part}-`)),
  networksOf: async (container: string) => (yard.apps.some(({ appName, status }) => status === "done" && container.startsWith(appName)) ? [`${container.split("-").slice(0, 2).join("-")}_default`] : []),
  roomFor: vi.fn(async () => ({ needs: {}, free: { disk: 1e12, memory: 1e10 }, possible: true })),
};

export const pages = { waitForPage: async ({ host }: { host: string }) => { yard.addressed.add(host); return yard.page; }, checkPage: async () => yard.page };
