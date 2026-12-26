import { z } from "zod";
import { CONTEXT_ID } from "../dist/context/context-graph/project.js";
import { evaluateFeatureFlag, validFlagKey } from "./blueprint/feature-flags.js";
import { dashboardOrigin, readJson, requestDashboard, validSessionToken } from "./blueprint/recovery-transport.js";
import { ToolError } from "./errors.js";

const scopeId = () => z.string().max(128).refine(value => CONTEXT_ID.test(value), "Invalid scope ID.");
const key = z.string().max(64).refine(validFlagKey, "Invalid feature flag key.");
export const flagScope = z.object({
  projectId: scopeId().describe("Project ID from list_projects"),
  environmentId: scopeId().optional().describe("Environment ID in this project for an override"),
}).strict();

export const flagEvaluation = flagScope.extend({
  key: key.describe("Exact flag key from list_feature_flags"),
  subject: z.string().min(1).max(256).refine(value => !/\p{Cc}/u.test(value), "Invalid subject.")
    .optional().describe("Stable opaque rollout subject ID (default anonymous)"),
});

const responseSchema = z.object({
  projectId: scopeId(),
  environmentId: scopeId().nullable(),
  flags: z.array(z.object({
    key, enabled: z.boolean(), percentage: z.number().int().min(0).max(100),
    overrides: z.record(scopeId(), z.boolean()),
  })).max(256),
});

// Use only the operator-configured origin and a separate dashboard session.
// The dashboard checks its own fresh account, project and environment grants.
async function readFlags({ projectId, environmentId }: z.infer<typeof flagScope>) {
  const origin = dashboardOrigin(process.env);
  const token = process.env.SWITCHYARD_MCP_SESSION_COOKIE;
  if (!origin || !validSessionToken(token)) {
    throw new ToolError("Configure a trusted public HTTPS SWITCHYARD_DASHBOARD_URL and SWITCHYARD_MCP_SESSION_COOKIE for feature flags.");
  }
  const url = new URL(`/api/projects/${projectId}/feature-flags`, origin);
  if (environmentId) url.searchParams.set("environmentId", environmentId);
  try {
    const response = await requestDashboard(url.href, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Origin: origin, Cookie: `switchyard_session=${token}` },
    });
    if (response.ok && response.body) {
      const data = responseSchema.parse(await readJson(response.body, 1024 * 1024));
      if (data.projectId === projectId && data.environmentId === (environmentId ?? null) &&
          new Set(data.flags.map(flag => flag.key)).size === data.flags.length &&
          !JSON.stringify(data).includes(token)) return data.flags;
    }
  } catch {
    // Never surface upstream exceptions, validation details, or response bodies.
  }
  throw new ToolError("Feature flags unavailable. Check the dashboard session and project or environment access.");
}

export async function listFlags(input: unknown) {
  const scope = flagScope.safeParse(input);
  if (!scope.success) throw new ToolError("Invalid feature flag scope.");
  const { environmentId } = scope.data;
  const flags = await readFlags(scope.data);
  return { ...scope.data, flags: flags.map(({ key, enabled, percentage, overrides }) => ({
    key, enabled, percentage,
    override: environmentId && Object.hasOwn(overrides, environmentId) ? overrides[environmentId] : undefined,
  })) };
}

export async function evaluateFlag(input: unknown) {
  const request = flagEvaluation.safeParse(input);
  if (!request.success) throw new ToolError("Invalid feature flag evaluation.");
  const { projectId, environmentId, key } = request.data;
  const flags = await readFlags(request.data);
  const flag = flags.find(item => item.key === key);
  if (!flag) throw new ToolError("Unknown feature flag. Check list_feature_flags.");
  // Reuse the dashboard evaluator without putting subject IDs into URL logs or tool results.
  return { projectId, environmentId, key, value: evaluateFeatureFlag(flag, request.data) };
}
