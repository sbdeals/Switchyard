/** New apps: from an image, from source code, from the catalogue, from a compose file. And databases. */
import "server-only";
import { Refusal } from "../../core/route";
import { validateComposeFile } from "../../compose-validation";
import {
  createCompose, createComposeDomain, createDatabase, deployTemplate, ENGINES, listTemplates, readTemplate, type Engine,
} from "../../dokploy";
import { ENGINE_META } from "../../engines";
import { parseImageReference } from "../../image-ref";
import { randomPassword } from "../../names";
import { look } from "../../walls/docker";
import { SHARED_NETWORK } from "../../walls/names";
import { foreignIn } from "../../walls/stack";
import { namesOf } from "../../walls/words";
import { deployAndCheck } from "../deploy";
import { addGitApp, addImageApp, freeName, placeForNewApp, planForNewApp } from "../new-app";
import { addressFor, ownPorts, takenAddresses } from "../places";
import { decidedBy, fieldsOf, ownPort, reachesOf, read } from "../reach";
import { tool } from "../registry";
import { takenIn } from "../taken";
import type { PlanWithStamp } from "../types";
import { changeVariables, checkName } from "../variables";
import { findApp, forgetWorkspace, systemWorkspace } from "../workspace";

const PROJECT = { type: "string", description: "Leave it out for the usual one", maxLength: 80 } as const;
const VARIABLES = {
  type: "object", additionalProperties: { type: "string" },
  description: "{\"NAME\": \"value\"}. Never a password: ask_for_secret is for those",
} as const;

/** What an address of source code or of an image looks like. */
function readSource(source: string): { git: string } | { image: string } {
  const text = source.trim();
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Refusal(`"${text.slice(0, 120)}" isn't an address.`); }
    if (url.username || url.password) throw new Refusal("Leave the password out of the address. For private source code, the owner connects GitHub in Switchyard.");
    return { git: url.href };
  }
  if (/^(git@|ssh:)/i.test(text)) throw new Refusal("Use the https:// address of the source code.");
  if (!parseImageReference(text)) throw new Refusal(`"${text.slice(0, 120)}" is neither an image, like "nginx:alpine", nor the https:// address of source code.`);
  return { image: text };
}

const nameFrom = (source: string) => source.replace(/\.git$/, "").replace(/\/+$/, "").split("/").pop()!.split(/[:@]/)[0];

interface AddApp { source: string; name?: string; port?: number; variables?: Record<string, string>; project?: string; private?: boolean }

const addApp = tool<AddApp>({
  name: "add_app", title: "Add an app", risk: "danger",
  description: "Puts a new app or website online, from a Docker image or a public GitHub repository.",
  input: {
    type: "object", required: ["source"],
    properties: {
      source: { type: "string", description: "The name of the image, or the address of the repository on github.com", maxLength: 400 },
      name: { type: "string", description: "Short name", maxLength: 60 },
      port: { type: "integer", description: "The port it listens on, if you know it" },
      variables: VARIABLES, project: PROJECT,
      private: { type: "boolean", description: "true: no address, only other apps of its project can reach it" },
    },
  },
  doing: ({ source, name }) => `Adding ${name ?? nameFrom(source)}`,
  async plan({ source, name, project, port, variables = {}, private: hidden }, { actor }) {
    const from = readSource(source);
    if (port !== undefined && (port < 1 || port > 65_535)) throw new Refusal("A port is a number from 1 to 65535.");
    const names = Object.keys(variables).map(checkName);
    return planForNewApp({
      name: name ?? nameFrom(source), project, actor, open: !hidden,
      what: "image" in from ? `Download the ready-made app ${from.image} and start it` : `Download the code from ${from.git}, build the app and start it`,
      more: names.length ? [`With the settings ${names.join(", ")}`] : [],
    });
  },
  async run({ source, name, port, variables, project, private: hidden }, context) {
    const from = readSource(source);
    const wanted = await freeName(name ?? nameFrom(source), context.actor);
    const { environmentId } = await placeForNewApp(project, context.actor);
    const app = { name: wanted, environmentId, title: `Added ${wanted}`, port, variables, open: !hidden };
    return "image" in from ? addImageApp({ ...app, image: from.image }, context) : addGitApp({ ...app, url: from.git }, context);
  },
});

/** A new app that keeps to itself needs no question. One that reaches for more always does. */
const careful = (plan: PlanWithStamp, doors: readonly string[]): PlanWithStamp => (doors.length ? {
  ...plan, risk: "danger", final: true, why: [plan.why, "It reaches outside its own box. Only say OK if you know why it needs that."].filter(Boolean).join(" "),
} : plan);

const addFromCatalogue = tool<{ id: string; project?: string }>({
  name: "add_from_catalogue", title: "Install an app from the catalog", risk: "danger",
  description: "Installs a ready-made app with everything it needs. Take the id from find_in_catalogue.",
  input: { type: "object", required: ["id"], properties: { id: { type: "string", description: "The id that find_in_catalogue shows", maxLength: 120 }, project: PROJECT } },
  doing: ({ id }) => `Installing ${id}`,
  async plan({ id, project }, { actor }) {
    const template = await findTemplate(id);
    const file = await readTemplate(template.id);
    let doors = ["I can't read its file, so I can't say what it reaches on this computer"];
    try { if (file) ({ doors } = reachesOf(file)); } catch { /* That is what the line says. */ }
    const taken = ownPort(file, await ownPorts());
    if (taken) throw new Refusal(`${template.name} wants port ${taken} of this computer, and that one belongs to Switchyard. The owner can install it under Apps and give it another port there.`);
    const plan = await planForNewApp({
      name: template.name, project, actor, what: `Install ${template.name} from the catalog`,
      more: ["Make passwords for it, which I don't get to see", ...doors],
    });
    return { ...careful(plan, doors), stamp: file ?? "" };
  },
  async run({ id, project }, context) {
    const template = await findTemplate(id);
    await freeName(template.name, context.actor);
    const { environmentId } = await placeForNewApp(project, context.actor);
    context.note("Setting it up");
    const composeId = await deployTemplate(template.id, environmentId, await takenAddresses());
    forgetWorkspace();
    const service = await findApp(composeId, context.actor, { maxAgeMs: 0 });
    return deployAndCheck(service, context, { title: `Installed ${service.name}`, next: "The owner finds its first steps on its own page." });
  },
});

async function findTemplate(id: string) {
  const templates = await listTemplates();
  if (!templates.length) throw new Refusal("The catalog can't be loaded right now. It needs the internet.");
  const wanted = id.trim().toLowerCase();
  const template = templates.find((item) => item.id.toLowerCase() === wanted) ?? templates.find((item) => item.name.toLowerCase() === wanted);
  if (!template) throw new Refusal(`The catalog has no "${id.slice(0, 80)}". Search it with find_in_catalogue and use the id from there.`);
  return template;
}

const KINDS: Record<string, Engine> = { postgresql: "postgres", mongodb: "mongo" };

const addDatabase = tool<{ kind: string; name: string; project?: string }>({
  name: "add_database", title: "Add a database", risk: "change",
  description: "Adds a database (Postgres, MySQL, MariaDB, MongoDB, Redis). Then link an app to it with connect.",
  input: {
    type: "object", required: ["kind", "name"],
    properties: {
      kind: { type: "string", enum: [...ENGINES], description: "postgres fits almost everything" },
      name: { type: "string", description: "Short name", maxLength: 60 }, project: PROJECT,
    },
  },
  doing: ({ name }) => `Adding the database ${name}`,
  async plan({ kind, name, project }, { actor }) {
    const { label, versions } = ENGINE_META[(KINDS[kind] ?? kind) as Engine];
    return planForNewApp({ name, project, actor, open: false, what: `Start ${label} ${versions[0]}`, more: ["Make a password for it, which I don't get to see"] });
  },
  async run({ kind, name, project }, context) {
    const engine = (KINDS[kind] ?? kind) as Engine;
    const { image, versions, label } = ENGINE_META[engine];
    const wanted = await freeName(name, context.actor);
    const { environmentId } = await placeForNewApp(project, context.actor);
    context.note("Setting it up");
    const id = await createDatabase({
      engine, name: wanted, environmentId, databaseName: "app", databaseUser: "app", databasePassword: randomPassword(28), dockerImage: `${image}:${versions[0]}`,
    });
    forgetWorkspace();
    return deployAndCheck(await findApp(id, context.actor, { maxAgeMs: 0 }), context, {
      title: `Added ${wanted}`, next: `Link an app to this ${label} database with connect.`,
    });
  },
});

interface AddStack { name: string; file: string; variables?: Record<string, string>; project?: string; service?: string; port?: number }

const addStack = tool<AddStack>({
  name: "add_stack", title: "Add an app from a compose file", risk: "danger", advanced: true,
  description: "Create a Docker Compose stack. Write the complete Compose YAML for the requested services in file.",
  input: {
    type: "object", required: ["name", "file"],
    properties: {
      name: { type: "string", description: "Short name", maxLength: 60 },
      file: { type: "string", description: "Full YAML text starting with services: and containing the requested service names and images. Use named volumes for data. Omit published ports.", maxLength: 60_000 },
      service: { type: "string", description: "Which part has the web page", maxLength: 80 },
      port: { type: "integer", description: "Internal port of the web service. Omit when there is no web page." },
      variables: VARIABLES, project: PROJECT,
    },
  },
  doing: ({ name }) => `Adding ${name}`,
  async plan({ name, file, project, service, port, variables = {} }, { actor }) {
    Object.keys(variables).forEach(checkName);
    const problem = validateComposeFile(file, true);
    if (problem) throw new Refusal(problem);
    const { networks, places } = await look();
    const { images, doors, opens } = reachesOf(file, networks.map((network) => network.name));
    const mine = ownPort(file, await ownPorts(), variables);
    if (mine) throw new Refusal(`Port ${mine} of this computer belongs to Switchyard. Choose another one in the file.`);
    const [foreign] = foreignIn(file, []);
    if (foreign) throw new Refusal(`The file names the network ${foreign}, which belongs to something else. Leave it out: apps of the same project reach each other without it.`);
    if (service && !Object.hasOwn(fieldsOf(read(file).services), service)) throw new Refusal(`The file has no part called "${service}".`);
    if (service && !port) throw new Refusal("Say which port the page has inside.");
    // An app that doesn't run has its name all the same, and one day starts under it.
    const all = [...places, ...(await systemWorkspace()).services.map(({ appName }) => ({ appName, part: null, networks: [SHARED_NETWORK] }))];
    const [taken] = takenIn(file, all, service);
    if (taken) throw new Refusal(`“${taken}” is the name of something else on this server. Choose another one in the file.`);
    const deciding = doors.length ? Object.entries(variables).filter(([key]) => decidedBy(file, [key], variables).length) : [];
    const plan = await planForNewApp({
      name, project, actor, open: Boolean(service), opens, what: `Download and start ${namesOf(images).slice(0, 400)}`, more: [...doors, ...deciding.map(([key, value]) => `${key} is ${value.slice(0, 200)}`)],
    });
    return { ...careful(plan, doors), stamp: file };
  },
  async run({ name, file, project, service: page, port, variables }, context) {
    const wanted = await freeName(name, context.actor);
    const { environmentId } = await placeForNewApp(project, context.actor);
    context.note("Setting it up");
    const id = await createCompose(wanted, environmentId, file);
    if (page && port) {
      const { host, https, certificateType } = await addressFor(wanted);
      await createComposeDomain(id, page, host, port, { https, certificateType });
    }
    forgetWorkspace();
    const service = await findApp(id, context.actor, { maxAgeMs: 0 });
    if (variables) await changeVariables(service, { set: variables });
    return deployAndCheck(service, context, { title: `Added ${wanted}` });
  },
});

export const addTools = [addApp, addFromCatalogue, addDatabase, addStack];
