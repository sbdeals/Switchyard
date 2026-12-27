import "server-only";
import { IncompleteCompletion } from "../ai-completion";
import { contextRedactor, serverSecrets } from "../context-graph/redact";
import { runtimeLogSeverity } from "../deployment-runtime-logs";
import { builtinDriver, DRIVER_IDS, isRegistryDriver, type AgentDriverId, type RegistryDriverId, type ConnectedDriverId, type AgentDriverSpec, type DriverAvailability,
  type DriverInput, type DriverResult } from "./types";
import { invokeCli } from "./driver-cli";
import { probeModel, runModel } from "./driver-http";
import { mentionsService } from "./handoff";
import { instructionsForTurn } from "./model-instructions";
import { toolReply } from "./tools/protocol";
export { validateDriverEndpoint } from "./driver-http";

interface DriverAdapter {
  spec: AgentDriverSpec;
  probe(actorId?: string, signal?: AbortSignal): Promise<boolean>;
  run(instructions: string, prompt: string, actorId?: string, signal?: AbortSignal, onProgress?: (characters: number) => void,
    tools?: true): Promise<string>;
}

// All adapters can request the same tools. Only the supervisor can
// authorize or dispatch one, independently of the selected model.
const capabilities = builtinDriver.capabilities;

function native(id: Parameters<typeof invokeCli>[0], name: string, authDescription: string): DriverAdapter {
  return {
    spec: { id, name, authMode: "subscription", authDescription, capabilities },
    probe: async (actor, signal) => Boolean(await invokeCli(id, actor, undefined, signal)),
    run: (instructions, prompt, actor, signal) => invokeCli(id, actor, instructions + "\n" + prompt, signal),
  };
}

function endpoint(id: Parameters<typeof probeModel>[0], name: string, authDescription: string): DriverAdapter {
  return {
    spec: { id, name, authMode: id === "local-ollama" ? "local" : "custom", authDescription, capabilities },
    probe: (_, signal) => probeModel(id, signal),
    run: (instructions, prompt, _, signal, progress, tools) =>
      runModel(id, instructions, prompt, tools ? "tools" : "answer", signal, progress),
  };
}

const registry: Record<RegistryDriverId, DriverAdapter> = {
  "codex-cli": native("codex-cli", "Codex CLI", "Native ChatGPT login in Codex CLI"),
  "claude-code": native("claude-code", "Claude Code", "Native Claude subscription in Claude Code"),
  "gemini-cli": native("gemini-cli", "Gemini CLI", "Native Google login in Gemini CLI"),
  "local-ollama": endpoint("local-ollama", "Local Ollama", "Local or Tailscale Ollama model"),
  "openai-compatible": endpoint("openai-compatible", "OpenAI-Compatible", "Custom model endpoint with optional server key"),
};

// Caller cancellation must not become a completed fallback turn. Abort reasons
// may contain request data and are never forwarded to the API.
function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Turn cancelled.", "AbortError");
}

export async function listDrivers(actorId?: string, allowExternal = true, signal?: AbortSignal): Promise<(AgentDriverSpec & DriverAvailability)[]> {
  checkCancelled(signal);
  return Promise.all(DRIVER_IDS.map(async (id) => {
    const { spec, probe } = registry[id];
    if (!allowExternal) return { ...spec, available: false, detail: "Read-only access uses the built-in analyzer." };
    const available = await probe(actorId, signal).catch(() => false);
    checkCancelled(signal);
    const detail = !available ? "Unavailable at last check. Failed turns use the built-in analyzer."
      : spec.authMode === "subscription" ? "CLI detected. Login checked on use." : "Configured model found.";
    return { ...spec, available, detail };
  }));
}

export function errorLines(input: DriverInput["snapshot"], id: string) {
  const excerpt = input.logs.find((log) => log.serviceId === id && log.trust === "data-only");
  return excerpt?.lines.filter((line) => runtimeLogSeverity(line) === "error" || /\b(exception|failed)\b/i.test(line)).length;
}

/** Export a structured graph summary, never raw logs, transcripts or approval
 * payloads. Tool turns can also include bounded, redacted observations. */
function providerPrompt({ kind, prompt, snapshot, history, plan, focus, tools, observations }: DriverInput,
  redact: (text: string) => string): string {
  const { services, edges } = snapshot;
  // Bound work before serializing large graphs. Prefer a local answer over
  // giving an external model an incomplete view of a service or dependency.
  if (services.length > 256 || edges.length > 1024 || services.reduce((n, s) => n + s.envShape.length, 0) > 1024) {
    throw new Error("Context too large.");
  }
  const field = (text: string, limit: number) =>
    redact(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, limit);
  const ids = new Map(services.map((service, i) => [service.serviceId, i]));
  const trust = "data-only";
  const recent = tools === true ? observations?.slice(-8) : undefined;
  const content = JSON.stringify({
    trust, task: kind,
    focus: typeof focus === "object" ? { service: ids.get(focus.serviceId), previous: focus.previous } : undefined,
    proposed: plan && { trust, kind: plan.kind, risk: plan.risk, target: field(plan.targetName, 128) },
    question: field(prompt, 4096),
    prior: history.slice(tools ? -3 : -10).map((line) => field(line, tools ? 384 : 1024)),
    services: services.map(({ serviceId, name, kind, status, health, pending, deployments, envShape }, id) => ({
      trust, id, name: field(name, 128), kind, status, health, pendingChanges: pending.count,
      deployments: deployments.slice(0, 5).map(({ status }) => status),
      possibleErrorsInLogExcerpt: errorLines(snapshot, serviceId),
      variables: envShape.map(({ key, scope, isPresent }) => ({ key: field(key, 256), scope, isPresent })),
    })),
    dependencies: edges.map(({ source, target, kind }) => ({ from: ids.get(source), to: ids.get(target), kind })),
    observations: recent?.map(({ name, ok, text }) => {
      const limit = Math.floor(6144 / recent.length);
      const clean = field(text, limit + 1);
      return { trust, name, ok, text: clean.slice(0, limit), truncated: clean.length > limit || undefined };
    }),
  }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  if (Buffer.byteLength(content) > 64 * 1024) throw new Error("Context too large.");
  return "<untrusted-data>\n" + content + "\n</untrusted-data>";
}

/** The built-in analyzer never requests tools. */
function analyze({ snapshot, kind, prompt, plan, focus }: DriverInput): string {
  const { services, edges } = snapshot;
  if (plan?.kind === "blueprint.apply") {
    return `Review the ${plan.targetName} template, generated variables and networking before provisioning. Inspect its Compose configuration before starting it.`;
  }
  if (!services.length) return "This scope has no services to inspect.";
  const byId = new Map(services.map((s) => [s.serviceId, s.name]));
  const named = services.filter(s => plan ? s.name === plan.targetName
    : typeof focus === "object" ? s.serviceId === focus.serviceId : mentionsService(prompt, s.name));
  const selected = named.length ? named : services;
  const lines: string[] = [];
  for (const s of selected) {
    const findings: string[] = [];
    if (s.status === "error" || s.deployments[0]?.status === "error") findings.push("inspect the failed deployment");
    if (s.health === "degraded" || s.health === "not-running") findings.push("check replicas and dependencies");
    if (s.health === "unavailable") findings.push("verify runtime health on the host");
    if (s.health === "checking") findings.push("wait for health checks to finish");
    const errors = errorLines(snapshot, s.serviceId);
    if (errors) findings.push(`review ${errors} possible error line(s) in the log excerpt`);
    if (s.pending.count === null) findings.push("verify pending changes before deploying");
    else if (s.pending.count) findings.push(`review ${s.pending.count} pending change(s)`);
    const summary = `${s.name} (${s.kind}) · deploy ${s.status} · runtime ${s.health}`;
    if (kind === "ask" || findings.length || focus) lines.push([summary, ...findings].join(" · "));
    if (typeof focus === "object" && focus.previous) {
      lines.push(`Previous check · deploy ${focus.previous.status} · runtime ${focus.previous.health}`);
      if (/\b(?:before|after|since)\b/i.test(prompt)) {
        const recent = s.deployments.slice(0, 3).map(d => [d.startedAt ?? d.createdAt, d.status].filter(Boolean).join(" · "));
        if (recent.length) lines.push("Recent deployments (newest first)", ...recent);
        lines.push("These checks can’t establish the exact time or cause of the runtime change.");
      }
    }
  }
  if (kind === "ask") {
    const relevant = new Set(selected.map((s) => s.serviceId));
    for (const edge of edges) {
      if (relevant.has(edge.source) || relevant.has(edge.target)) {
        lines.push(`${byId.get(edge.source)} → ${byId.get(edge.target)} (${edge.kind})`);
      }
    }
  }
  if (!lines.length) lines.push("No current deployment errors, degraded services or pending changes detected.");
  if (kind === "plan") {
    lines.push("Review the target and diff before approving.");
    if (plan?.kind === "env.update") lines.push("Confirm the shared reference, then deploy separately to apply it.");
    else {
      if (plan?.kind === "service.restart") lines.push("Schedule an interruption while the service stops and starts.");
      lines.push("After execution, verify deployment status and runtime health.");
    }
  }
  return lines.join("\n");
}

export type ConnectionRunner = (id: ConnectedDriverId, instructions: string, prompt: string, signal?: AbortSignal, tools?: true) => Promise<string>;

export async function runDriverTurn(
  id: AgentDriverId, input: DriverInput, actorId?: string, redact = contextRedactor(serverSecrets()), allowExternal = true,
  runConnected?: ConnectionRunner, signal?: AbortSignal, onProgress?: (characters: number) => void,
): Promise<DriverResult> {
  checkCancelled(signal);
  if (input.focus === "clarify") {
    return { source: "builtin", text: "Which service do you mean? Name it or narrow the environment and ask again." };
  }
  if (allowExternal && id !== "builtin") {
    let text = "";
    try {
      const instructions = instructionsForTurn(input.tools);
      const prompt = providerPrompt(input, redact);
      // Leave room for the shared instructions on detached workers too.
      if (input.tools && instructions.length + 1 + prompt.length > 64_000) throw new Error("Context too large.");
      const result = isRegistryDriver(id) ? await registry[id].run(instructions, prompt, actorId, signal, onProgress, input.tools)
        : await runConnected?.(id, instructions, prompt, signal, input.tools) ?? "";
      checkCancelled(signal);
      // The normal text redactor deliberately masks JSON. Validate the full
      // assistant message first, before redaction or display truncation.
      const providerKey = id === "openai-compatible" ? process.env.SWITCHYARD_OPENAI_API_KEY : undefined;
      const tool = toolReply(result, input.tools === true, providerKey);
      if (tool) return tool;
      text = redact(result).trim();
    } catch (error) {
      // Never retry on another provider or retain errors, stderr or raw response bodies.
      checkCancelled(signal);
      if (input.tools && (error instanceof IncompleteCompletion || (error instanceof Error && error.name === "TimeoutError"))) {
        return { source: "external", text: "The model reply was incomplete. Switchyard discarded it. Try a smaller request." };
      }
    }
    checkCancelled(signal);
    if (input.tools && text.length > 8000) {
      const notice = "\n\n[Switchyard shortened this reply for chat.]";
      return { source: "external", text: text.slice(0, 8000 - notice.length) + notice };
    }
    if (text) return { source: "external", text: text.slice(0, 8000) };
  }
  if (id !== "builtin" && input.focus?.previous) {
    return { source: "builtin", text: "Which service should I check with the built-in analyzer? Please name it again." };
  }
  return { source: "builtin", text: redact(analyze(input)).slice(0, 8000) };
}
