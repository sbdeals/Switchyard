import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CONTEXT_ID } from "../context-graph/project";
import { AgentError, forbidden } from "./errors";
import { AGENT_ACCESS, isAgentAccess, normalizeAgentName, type AgentSettings } from "./preferences-types";
import type { AgentSessionStore } from "./store";

// One encrypted record makes a rename and a project permission change atomic.
// Separate versions let unrelated projects change access without invalidating each other.
const preferences = z.strictObject({
  version: z.literal(1),
  name: z.string().refine(name => normalizeAgentName(name) === name),
  nameVersion: z.union([z.literal(""), z.uuidv4()]),
  projects: z.array(z.strictObject({
    projectId: z.string().regex(CONTEXT_ID),
    access: z.enum(AGENT_ACCESS),
    version: z.uuidv4(),
  })),
}).refine(({ projects }) => new Set(projects.map(p => p.projectId)).size === projects.length);
type Preferences = z.infer<typeof preferences>;

function decode(value: unknown): Preferences {
  if (value === undefined) return { version: 1, name: "Agent", nameVersion: "", projects: [] };
  const parsed = preferences.safeParse(value);
  if (!parsed.success) throw new Error("Invalid agent settings.");
  return parsed.data;
}

function view(store: AgentSessionStore, projectId: string, canEdit: boolean, state: Preferences): AgentSettings {
  const project = state.projects.find(p => p.projectId === projectId);
  return {
    name: state.name,
    access: canEdit ? project?.access ?? "ask" : "read",
    canEdit,
    revision: store.settingsRevision(projectId, canEdit, state.nameVersion, project?.version ?? ""),
  };
}

export async function readAgentSettings(store: AgentSessionStore, projectId: string, canEdit: boolean): Promise<AgentSettings> {
  return view(store, projectId, canEdit, decode(await store.readSettings()));
}

export function withAgentSettings<T>(
  store: AgentSessionStore, projectId: string, canEdit: boolean,
  operation: (settings: AgentSettings) => Promise<T>,
): Promise<T> {
  return store.withSettings(value => operation(view(store, projectId, canEdit, decode(value))));
}

export async function writeAgentSettings(
  store: AgentSessionStore, projectId: string, canEdit: boolean,
  input: { name?: unknown; access?: unknown; revision?: unknown },
): Promise<AgentSettings> {
  const name = normalizeAgentName(input.name);
  const { access, revision } = input;
  if (!name) throw new AgentError(400, "Choose a display name with 1 to 24 visible characters.");
  if (!isAgentAccess(access) || typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new AgentError(400, "Invalid agent settings.");
  }
  if (!canEdit && access !== "read") forbidden();
  return store.withSettings(async (value, save) => {
    const state = decode(value);
    const current = view(store, projectId, canEdit, state);
    if (revision !== current.revision) throw new AgentError(409, "Agent settings changed. Refresh and try again.");
    if (name === current.name && access === current.access) return current;
    if (name !== current.name) {
      state.name = name;
      state.nameVersion = randomUUID();
    }
    if (access !== current.access) {
      state.projects = state.projects.filter(p => p.projectId !== projectId);
      state.projects.push({ projectId, access, version: randomUUID() });
    }
    await save(state);
    return view(store, projectId, canEdit, state);
  });
}
