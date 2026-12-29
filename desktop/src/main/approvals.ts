import type { Cookie, Session } from "electron";

import { SESSION_COOKIE } from "./autologin.js";

/** The fields used from dashboard/src/agent/lib/core/types.ts#Approval. */
interface Approval {
  id: string;
  status: string;
  plan: { title: string; why?: string };
}

/** Return a function that withdraws the system notification. */
export type Notify = (title: string, body: string) => () => void;

/**
 * Keep listening while the window is hidden in the tray. Node's fetch avoids
 * tying up one of the browser's six connections to the dashboard.
 */
export function watchApprovals(
  ses: Session, dashboardUrl: string, notify: Notify, tryAgainMs = 5_000, onComputerChange?: () => void,
): () => void {
  const shown = new Map<string, () => void>();
  let connection: AbortController | undefined;
  let retry: NodeJS.Timeout | undefined;

  const close = (id: string): void => {
    shown.get(id)?.();
    shown.delete(id);
  };
  const clear = () => { for (const id of shown.keys()) close(id); };
  const see = ({ id, status, plan }: Approval): void => {
    if (status !== "waiting") return close(id);
    if (!shown.has(id)) {
      shown.set(id, notify("Switchyard needs your OK", [plan.title, plan.why].filter(Boolean).join("\n")));
    }
  };

  const follow = async (signal: AbortSignal): Promise<void> => {
    const cookies = await ses.cookies.get({ url: dashboardUrl, name: SESSION_COOKIE });
    if (signal.aborted) return;
    if (cookies.length !== 1 || !cookies[0]?.value) return clear();
    const headers = { cookie: `${SESSION_COOKIE}=${cookies[0].value}` };
    const get = async (path: string) => {
      const response = await fetch(dashboardUrl + path, { headers, signal, redirect: "error" });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) clear();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    };

    // Open the stream first so nothing arriving during the snapshot is lost.
    const live = await get("/api/agent/live");
    const { approvals } = await (await get("/api/agent/approvals")).json() as { approvals: Approval[] };
    if (signal.aborted) return;
    for (const id of shown.keys()) if (!approvals.some((approval) => approval.id === id)) close(id);
    approvals.forEach(see);
    let text = "";
    for await (const piece of live.body!.pipeThrough(new TextDecoderStream(), { signal })) {
      if (signal.aborted) return;
      const events = (text + piece).split("\n\n");
      text = events.pop()!;
      for (const event of events) {
        if (!event.startsWith("data: ")) continue; // connected, heartbeat
        const { type, approval, area } = JSON.parse(event.slice(6)) as { type: string; approval: Approval; area?: string };
        if (type === "approval") see(approval);
        if (type === "settings" && area === "computer-use") onComputerChange?.();
      }
    }
  };

  const connect = () => {
    const link = new AbortController();
    connection = link;
    // The dashboard can be restarting, signed out, or running an older version.
    void follow(link.signal).catch(() => {}).finally(() => {
      link.abort(); // Also close the live stream if the snapshot failed.
      if (connection === link) retry = setTimeout(connect, tryAgainMs);
    });
  };
  const stop = () => {
    clearTimeout(retry);
    connection?.abort();
    connection = undefined;
    clear();
  };
  const changed = (_event: unknown, cookie: Cookie) => {
    if (cookie.name !== SESSION_COOKIE) return;
    stop();
    onComputerChange?.();
    connect();
  };
  ses.cookies.on("changed", changed);
  connect();
  return () => {
    ses.cookies.removeListener("changed", changed);
    stop();
  };
}
