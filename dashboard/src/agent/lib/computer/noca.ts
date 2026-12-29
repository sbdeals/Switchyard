/** NVIDIA NOCA v0.0.2 controllers. Only the owner supplies the connection.
 * https://github.com/NVIDIA/NOCA/tree/v0.0.2/controllers/docs */
import "server-only";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { z } from "zod";
import { Refusal } from "../core/route";

export type NocaConnection = { origin: string; ca: string; token: string };
export type NocaController = "computer" | "browser" | "terminal";
export const nocaActions = [
  "observe", "click", "scroll", "type", "key", "browser_read", "browser_navigate",
  "browser_click", "browser_fill", "browser_close", "command",
] as const;
export type NocaInput = {
  action: typeof nocaActions[number];
  x?: number; y?: number; ref?: string; state?: string; text?: string; index?: number; amount?: number;
};

export function controllerFor(action: NocaInput["action"]): NocaController {
  return action === "command" ? "terminal" : action.startsWith("browser_") ? "browser" : "computer";
}

export function validateConnection({ origin, ca, token }: NocaConnection): void {
  if (typeof origin !== "string" || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(origin) || !URL.canParse(origin) ||
      typeof token !== "string" || token.length > 4096 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token)) {
    throw new Refusal("Enter the controller's HTTPS origin and bearer token.");
  }
  try {
    if (typeof ca !== "string" || ca.length > 64_000 ||
        !/^-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\r\n]+-----END CERTIFICATE-----$/.test(ca.trim()) ||
        !new X509Certificate(ca).ca) throw new Error();
  } catch {
    throw new Refusal("Use the controller's public CA certificate in PEM format.");
  }
}

const root = z.string().regex(/^root_[A-Za-z0-9_-]{4,123}$/);
const state = z.string().regex(/^state_[A-Za-z0-9_-]{4,122}$/);
const ref = z.string().max(128).regex(/^@e[1-9][0-9]*$/);
const text = z.string().min(1).max(65_536);
const px = z.int().min(0).max(1_000_000);
const keys = (value: string) => value === "+" ? [value] : value.split("+");
const amount = z.int().min(-10_000).max(10_000).refine(n => n !== 0);
const index = z.int().nonnegative();
const browser = { state: z.uuid() };
const webAddress = z.string().max(8192).refine(value => {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
});
const inputs = z.union([
  z.strictObject({ action: z.literal("observe"), text: z.string().trim().min(1).max(1024).optional() }),
  z.strictObject({ action: z.literal("observe"), ref: root, text: z.literal("visual").optional() }),
  z.strictObject({ action: z.literal("click"), state, ref }),
  z.strictObject({ action: z.literal("click"), state, x: px, y: px }),
  z.strictObject({ action: z.literal("scroll"), state, ref, amount }),
  z.strictObject({ action: z.literal("scroll"), state, x: px, y: px, amount }),
  z.strictObject({ action: z.literal("type"), state, text, ref: ref.optional() }),
  z.strictObject({ action: z.literal("key"), state, text: text.max(64).refine(v => keys(v).length <= 32 && keys(v).every(Boolean)) }),
  z.strictObject({ action: z.literal("browser_navigate"), state: browser.state.optional(), text: webAddress }),
  z.strictObject({ action: z.enum(["browser_read", "browser_close"]), ...browser }),
  z.strictObject({ action: z.literal("browser_click"), ...browser, index }),
  z.strictObject({ action: z.literal("browser_fill"), ...browser, index, text }),
  z.strictObject({ action: z.literal("command"), text }),
]);

export function validateNoca(input: unknown): NocaInput {
  const checked = inputs.safeParse(input);
  if (!checked.success) throw new Refusal("Check the computer action and its arguments. Use the state and targets from the latest observation.");
  return checked.data;
}

type Call = (path: string, body?: object) => Promise<unknown>;

// A fresh TLS connection, no redirects or automatic retries. Never forward
// controller diagnostics, which may contain typed text, paths or credentials.
function send({ origin, ca, token }: NocaConnection, signal: AbortSignal, path: string, body?: object) {
  return new Promise<unknown>((resolve, reject) => {
    signal.throwIfAborted();
    const req = request(new URL(path, origin), {
      method: body ? "POST" : "GET", ca, agent: false, rejectUnauthorized: true, signal,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    }, res => {
      res.on("error", reject);
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        let message = `NOCA returned HTTP ${status}. Check the current state before repeating the action.`;
        if (status === 401 || status === 403) message = "NOCA refused access. Check the controller token and permissions.";
        if ([404, 409, 410].includes(status) && /^\/(accessibility|screenshot|keyboard|mouse)\//.test(path)) {
          message = "The desktop observation may have expired or the window changed. Observe again and check the target before requesting a new approval.";
        }
        if (status === 404 && path === "/accessibility/snapshot") {
          message = "NOCA found no accessibility window for that ID. List windows again and pass the semantic_observe root_id as ref. A visual_observe ID only works with text set to visual.";
        }
        if (status === 404 && path.startsWith("/screenshot/")) {
          message = "NOCA found no visual window for that ID. List windows again and pass its visual_observe root_id as ref with text set to visual.";
        }
        reject(new Refusal(message));
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          reject(new Refusal("The NOCA response was too large. Check the result before repeating the action."));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Refusal("NOCA returned an unreadable response.")); }
      });
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
}

// Strip image data, redacted fields and provider metadata before the model
// sees an observation. NOCA uses distinct visual and accessibility states.
const field = z.object({ status: z.string(), value: z.union([z.string(), z.boolean(), z.number(), z.null()]).optional() })
  .transform(f => f.status === "present" ? f.value : undefined);
const node = z.object({
  ref, role: z.string(), protected: z.boolean(), name: field, text: field, value: field,
  actions: z.array(z.string()), focused: z.boolean().optional(), enabled: z.boolean().optional(),
}).transform(n => n.protected ? { ref: n.ref, role: n.role, protected: true } : n);
const windows = z.object({ truncated: z.boolean().optional(), roots: z.array(z.object({
  root_id: root, title: z.string().optional(), app_name: z.string().optional(), focused: z.boolean(),
  active: z.boolean().optional(), capabilities: z.array(z.string()).optional(),
})) });
const header = z.object({ state_id: state, root_id: root, expires_at: z.string().optional() });
const snapshot = z.object({ state: z.object({
  header, outline: z.array(node),
}) });
const visual = z.object({ state: z.object({
  header,
  geometry: z.object({ image_width_px: px.positive(), image_height_px: px.positive() }),
}) });
function data(response: unknown) {
  const result = z.object({ ok: z.boolean(), data: z.unknown() }).parse(response);
  if (!result.ok) throw new Refusal("NOCA could not confirm the action. Observe the window again before continuing.");
  return result.data;
}

async function listWindows(call: Call, query?: string) {
  // Ask NOCA to filter before its result limit. A busy desktop may have
  // hundreds of entries, including separate UIA and visual IDs for one HWND.
  const params = new URLSearchParams({ limit: "500" });
  if (query) params.set("query", query);
  const { roots, truncated } = windows.parse(data(await call(`/accessibility/windows?${params}`)));
  const semantic = (item: typeof roots[number]) => item.capabilities?.includes("semantic_observe") ?? false;
  roots.sort((a, b) => Number(semantic(b)) - Number(semantic(a)));

  // Leave space for gateway quoting. Cutting through a root ID produces a
  // valid-looking but unusable target. Only emit complete window records.
  const shown = [];
  let remaining = 10_000;
  for (const item of roots) {
    const window = {
      root_id: item.root_id, title: item.title, app_name: item.app_name,
      active: item.active || undefined, focused: item.focused || undefined,
      capabilities: item.capabilities,
      text: !semantic(item) && item.capabilities?.includes("visual_observe") ? "visual" : undefined,
    };
    remaining -= JSON.stringify(window).length + 1;
    if (remaining < 0) break;
    shown.push(window);
  }
  return JSON.stringify({
    observe: "Use root_id as ref. For fields and controls choose semantic_observe and omit text. For coordinates or focused keys choose visual_observe and set text to visual.",
    truncated: Boolean(truncated || shown.length < roots.length),
    filter: "Observe without ref and set text to part of the window title or app name to narrow the list.",
    roots: shown,
  });
}

async function desktop(call: Call, { action, ref, state, x, y, text, amount }: NocaInput) {
  if (action === "observe") {
    if (!ref) return listWindows(call, text);
    if (text === "visual") {
      const result = visual.parse(data(await call(`/screenshot/?root_id=${encodeURIComponent(ref)}&media_type=image%2Fjpeg`)));
      return JSON.stringify(result.state);
    }
    const result = snapshot.parse(data(await call("/accessibility/snapshot", {
      scope: { type: "root", root_id: ref }, view: "actionable", retain: true, max_nodes: 200, max_depth: 25,
    })));
    return JSON.stringify(result.state);
  }
  const target = ref ? { ref } : x !== undefined ? { point: { space: "capture_px", x, y } } : { focused: true };
  const transaction = { state_id: state, deadline_ms: 20_000, idempotency_key: randomUUID() };
  const base = { ...transaction, target };
  let response: unknown;
  switch (action) {
    case "click": response = await call("/mouse/click", base); break;
    case "scroll": response = await call("/mouse/scroll", {
      ...base, direction: amount! > 0 ? "down" : "up", amount: Math.abs(amount!),
    }); break;
    case "type":
      // v0.0.2 accepts a ref on /keyboard/type but rejects semantic
      // type_text during admission. A writable UIA field uses set_text.
      response = ref
        ? await call("/accessibility/action", { ...transaction, action: { action: "set_text", target, text } })
        : await call("/keyboard/type", { ...base, text });
      break;
    case "key": {
      const chord = keys(text!);
      response = chord.length > 1 ? await call("/keyboard/hotkey", { ...base, keys: chord })
        : await call("/keyboard/keyPress", { ...base, key: text });
      break;
    }
    default: throw new Refusal("Unknown desktop action.");
  }
  const outcome = z.object({ results: z.array(z.object({
    dispatched: z.literal(true), execution: z.object({ status: z.literal("dispatched"), provider_accepted: z.boolean().nullable() }),
    cleanup: z.object({ status: z.enum(["not_needed", "completed"]) }), error: z.null().optional(),
  })).length(1) }).safeParse(data(response));
  if (!outcome.success || outcome.data.results[0].execution.provider_accepted === false) {
    throw new Refusal("NOCA could not confirm dispatch and cleanup. Observe again before repeating the action.");
  }
  return "Input dispatched. Observe the window again to verify the result.";
}

// Use random handles scoped to the configured controller. NOCA's own session
// IDs are predictable timestamps and must never come from the model.
const shared = globalThis as typeof globalThis & { __switchyardBrowserSessions?: Map<string, { owner: string; id: string }> };
const sessions = shared.__switchyardBrowserSessions ??= new Map<string, { owner: string; id: string }>();
async function browse(call: Call, { origin, ca, token }: NocaConnection, { action, state, text, index }: NocaInput, scope?: string) {
  const owner = createHash("sha256").update(JSON.stringify([origin, ca, token, scope])).digest("hex");
  const handle = state ?? randomUUID();
  if (!state) {
    const opened = z.object({ session_id: z.string().min(1).max(256) }).parse(await call("/session/initiate", {}));
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
    sessions.set(handle, { id: opened.session_id, owner });
  }
  const session = sessions.get(handle);
  if (!session || session.owner !== owner) throw new Refusal("This browser session is unavailable. Start with browser_navigate.");
  const body = { session_id: session.id };
  try {
    if (action === "browser_read") {
      const { result } = z.object({ result: z.object({
        title: z.string(), url: z.string(), interactive_elements: z.string(),
      }) }).parse(await call("/state/get_current_state", body));
      return JSON.stringify({ state: handle, ...result });
    }
    let response: unknown;
    switch (action) {
      case "browser_navigate": response = await call("/navigation/go_to_url", { ...body, url: text }); break;
      case "browser_click": response = await call("/interaction/click_element", { ...body, index }); break;
      case "browser_fill": response = await call("/interaction/input_text", { ...body, index, text }); break;
      case "browser_close": response = await call("/session/cleanup", body); break;
      default: throw new Refusal("Unknown browser action.");
    }
    z.object({ result: z.string() }).parse(response);
    if (action === "browser_close") {
      sessions.delete(handle);
      return "Browser session closed.";
    }
    return `Browser state ${handle}. Use browser_read with this state to verify the page and get fresh element indices.`;
  } catch (error) {
    if (!state) {
      sessions.delete(handle);
      await call("/session/cleanup", body).catch(() => {});
    }
    throw error;
  }
}

export async function runNoca(connection: NocaConnection, input: NocaInput, signal?: AbortSignal, scope?: string): Promise<string> {
  validateConnection(connection);
  const checked = validateNoca(input);
  const timeout = AbortSignal.timeout(45_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const call: Call = (path, body) => send(connection, stop, path, body);
  try {
    let result: string;
    switch (controllerFor(checked.action)) {
      case "terminal": {
        const command = z.object({ success: z.boolean(), return_code: z.int().nullable(), output: z.string().nullable() })
          .parse(await call("/command/execute", { command: checked.text, timeout: 20 }));
        if (!command.success || command.return_code !== 0) {
          throw new Refusal(`The terminal command failed (exit ${command.return_code ?? "unknown"}).`);
        }
        result = command.output || "Command completed with no output.";
        break;
      }
      case "browser": result = await browse(call, connection, checked, scope); break;
      case "computer": result = await desktop(call, checked); break;
    }
    stop.throwIfAborted();
    const clean = result.replaceAll(connection.token, "[redacted]");
    return clean.length > 12_000 ? clean.slice(0, 12_000) + "\n[truncated]" : clean;
  } catch (error) {
    if (stop.aborted) throw new Refusal("Stopped waiting for NOCA. Check the result before repeating the action.");
    if (error instanceof Refusal) throw error;
    if (error instanceof z.ZodError) throw new Refusal("Unexpected NOCA response. Check the controller version and action result.");
    throw new Refusal("Could not reach NOCA. Check the HTTPS address, certificate and controller status.");
  }
}
