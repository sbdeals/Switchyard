import { createHmac } from "node:crypto";
import type { Session } from "electron";
import { SESSION_COOKIE } from "./autologin.js";
import { showComputerOverlay } from "./computer-overlay.js";

type Control = { id: string; state: "pending" | "active"; name: string };
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const sessionId = new RegExp("^" + uuid + "\\." + uuid + "$");
// Keep the interlock if the primary dashboard restarts during cancellation.
const unconfirmed = new Map<string, string>();

export function watchComputerSession(
  ses: Session, dashboard: string, secret: string, receipt: () => Promise<string | undefined>,
  active: () => boolean, holdController: (hold: boolean) => void,
) {
  let revision: string | undefined;
  let panel: ReturnType<typeof showComputerOverlay> | undefined;
  let id: string | undefined;
  let cancelled = unconfirmed.get(dashboard);
  let cancelling = false;
  let work: AbortController | undefined;
  let stopped = false;
  let lastTimestamp = 0;

  // Use the same owner session as the approvals stream. The panel never gets
  // cookies, signing material, a session ID or a generic network interface.
  const request = async (signal: AbortSignal, action?: "ready" | "cancel", target?: string): Promise<Control | null> => {
    const cookies = await ses.cookies.get({ url: dashboard, name: SESSION_COOKIE });
    if (cookies.length !== 1 || !cookies[0]?.value) throw Error("Not signed in.");
    const headers: Record<string, string> = {
      cookie: SESSION_COOKIE + "=" + cookies[0].value, origin: dashboard,
    };
    let body: string | undefined;
    if (action && target) {
      if (action === "ready" && (!revision || (await receipt()) !== revision ||
          !target.startsWith(revision + ".") || !active() || !panel?.visible())) {
        throw Error("Controller or Stop button unavailable.");
      }
      const at = lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
      headers["content-type"] = "application/json";
      headers["x-switchyard-desktop"] = createHmac("sha256", secret)
        .update(["noca-session-v1", target, action, at].join(":")).digest("hex");
      body = JSON.stringify({ id: target, action, at });
    }
    signal.throwIfAborted();
    const response = await fetch(dashboard + "/api/agent/computer-use/session", {
      method: body ? "POST" : "GET", headers, body, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_500)]),
    });
    if (!response.ok) throw Error("Could not verify computer control.");
    const { session } = await response.json() as { session: Control | null };
    if (session === null) return null;
    if (typeof session?.id !== "string" || !sessionId.test(session.id) ||
        (session.state !== "pending" && session.state !== "active") ||
        typeof session.name !== "string" || !session.name.trim()) throw Error("Invalid control session.");
    return session;
  };

  function finish() {
    id = undefined;
    panel?.close();
    panel = undefined;
  }
  async function confirmCancel() {
    if (!cancelled || cancelling) return;
    cancelling = true;
    const signal = new AbortController().signal;
    try {
      const current = await request(signal, "cancel", cancelled).catch(() => request(signal));
      if (current?.id === cancelled) return;
      if (unconfirmed.get(dashboard) === cancelled) unconfirmed.delete(dashboard);
      cancelled = undefined;
      finish();
      if (!stopped) holdController(false);
    } catch {
      // Remain stopped. Retry on the next poll even after losing the session.
    } finally { cancelling = false; }
  }
  function cancel() {
    if (!id || cancelled) return;
    cancelled = id;
    unconfirmed.set(dashboard, id);
    work?.abort();
    holdController(true);
    void confirmCancel();
    panel?.stopping();
  }

  async function check() {
    if (stopped) return;
    if (cancelled) return confirmCancel();
    if (work || !revision) return;
    const current = work = new AbortController();
    const { signal } = current;
    try {
      if (!active()) return cancel();
      const control = await request(signal);
      if (signal.aborted) return;
      if (control?.id !== id) finish();
      if (!control?.id.startsWith(revision + ".")) return;
      if (!panel) {
        id = control.id;
        // Never resume an old active session after losing the overlay.
        if (control.state !== "pending") return cancel();
        panel = showComputerOverlay(control.name, cancel);
        if (!(await panel.ready)) return cancel();
      }
      if (signal.aborted) return;
      const renewed = await request(signal, "ready", control.id);
      if (!signal.aborted && (renewed?.id !== id || renewed?.state !== "active")) cancel();
    } catch {
      if (!signal.aborted) cancel();
    } finally {
      if (work === current) work = undefined;
    }
  }

  if (cancelled) holdController(true);
  const timer = setInterval(check, 2_000);
  return {
    changed(next?: string) {
      if (next !== revision) {
        revision = next;
        work?.abort();
        if (id) cancel();
      }
      void check();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      work?.abort();
      cancel();
      finish();
    },
  };
}
