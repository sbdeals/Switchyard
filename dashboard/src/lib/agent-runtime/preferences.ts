import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CONTEXT_ID } from "../context-graph/project";
import { AgentError, forbidden } from "./errors";
import {
  AGENT_ACCESS, isAgentAccess, isToolRules, normalizeAgentName, sameToolRules, type AgentSettings, type ToolRules,
} from "./preferences-types";
import type { AgentSessionStore } from "./store";

// One encrypted record makes a rename and a project permission change atomic.
// Separate versions let unrelated projects change access without invalidating each other.
const legacyProject = z.strictObject({
  projectId: z.string().regex(CONTEXT_ID),
  access: z.enum(AGENT_ACCESS),
  version: z.uuidv4(),
});
const legacy = z.strictObject({
  version: z.literal(1),
  name: z.string().refine(name => normalizeAgentName(name) === name),
  nameVersion: z.union([z.literal(""), z.uuidv4()]),
  projects: z.array(legacyProject),
});
const settingsV2 = legacy.extend({
  version: z.literal(2),
  projects: z.array(legacyProject.extend({
    toolRules: z.custom<ToolRules>(isToolRules),
    reviewFullAccess: z.literal(true).optional(),
  }).refine(p => !p.reviewFullAccess || (p.access === "ask" && !Object.keys(p.toolRules).length))),
});
const preferences = z.discriminatedUnion("version", [legacy, settingsV2])
  .refine(({ projects }) => new Set(projects.map(p => p.projectId)).size === projects.length);
type Preferences = z.infer<typeof settingsV2>;

function decode(value: unknown): Preferences {
  if (value === undefined) return { version: 2, name: "Agent", nameVersion: "", projects: [] };
  const parsed = preferences.safeParse(value);
  if (!parsed.success) throw new Error("Invalid agent settings.");
  if (parsed.data.version === 2) return parsed.data;
  // Old Full only covered four actions selected by the user. Never turn that
  // choice into permission for autonomous shell commands. Persist on next edit.
  return {
    ...parsed.data, version: 2,
    projects: parsed.data.projects.map(p => p.access === "full"
      ? { ...p, access: "ask", toolRules: {}, reviewFullAccess: true }
      : { ...p, toolRules: {} }),
  };
}

function view(store: AgentSessionStore, projectId: string, canEdit: boolean, state: Preferences): AgentSettings {
  const project = state.projects.find(p => p.projectId === projectId);
  return {
    name: state.name,
    access: canEdit ? project?.access ?? "ask" : "read",
    canEdit,
    ...(canEdit && project ? { toolRules: project.toolRules } : {}),
    ...(canEdit && project?.reviewFullAccess ? { reviewFullAccess: true } : {}),
    revision: store.settingsRevision(projectId, canEdit, state.nameVersion, "tools-v2:" + (project?.version ?? "")),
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
  input: { name?: unknown; access?: unknown; revision?: unknown; toolRules?: unknown },
): Promise<AgentSettings> {
  const name = normalizeAgentName(input.name);
  const { access, revision, toolRules = {} } = input;
  if (!name) throw new AgentError(400, "Choose a display name with 1 to 24 visible characters.");
  if (!isAgentAccess(access) || typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision) || !isToolRules(toolRules)) {
    throw new AgentError(400, "Invalid agent settings.");
  }
  if (!canEdit && (access !== "read" || Object.keys(toolRules).length)) forbidden();
  return store.withSettings(async (value, save) => {
    const state = decode(value);
    const current = view(store, projectId, canEdit, state);
    // Even after fetching a fresh revision, an old dashboard can't consent to
    // expanded Full or discard rules it never displayed.
    if (revision !== current.revision || (input.toolRules === undefined &&
      (access === "full" || current.reviewFullAccess || Object.keys(current.toolRules ?? {}).length))) {
      throw new AgentError(409, "Agent settings changed. Refresh and try again.");
    }
    const changed = access !== current.access || !sameToolRules(toolRules, current.toolRules) || current.reviewFullAccess;
    if (name === current.name && !changed) return current;
    if (name !== current.name) {
      state.name = name;
      state.nameVersion = randomUUID();
    }
    if (changed) {
      state.projects = state.projects.filter(p => p.projectId !== projectId);
      state.projects.push({ projectId, access, toolRules, version: randomUUID() });
    }
    await save(state);
    return view(store, projectId, canEdit, state);
  });
}
