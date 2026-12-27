"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import type { RelayReply } from "@/lib/devices/types";
import { appDocument } from "./app-document";

export function AppViewer({ jobId }: { jobId: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<{ html: string; key: number }>();
  const [message, setMessage] = useState("Connecting to your app…");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let key = 0;
    let port: MessagePort | undefined;
    let queued = 0;
    let tail = Promise.resolve();

    async function send(data: Record<string, unknown>, client?: MessagePort) {
      if (signal.aborted || client !== port) return;
      const { path, method, body, contentType, id, navigate } = data;
      try {
        if (typeof path !== "string" || typeof method !== "string" ||
            typeof body !== "string" || body.length > 87384 ||
            (contentType !== undefined && typeof contentType !== "string")) throw new Error();
        // The frame never chooses the job, endpoint, credentials or headers.
        const payload = JSON.stringify({ action: "request", jobId, method, path, body, contentType });
        for (;;) {
          if (signal.aborted || client !== port) return;
          const response = await fetch("/api/devices", {
            method: "POST", headers: { "content-type": "application/json" }, body: payload,
            signal, redirect: "error", cache: "no-store",
          });
          if (!response.ok) {
            if (method === "GET" && [503, 429].includes(response.status) &&
                (await response.json()).code === "not_dispatched") {
              setMessage("Waiting for your app to reconnect…");
              await new Promise(resolve => setTimeout(resolve, 2000));
              continue;
            }
            if (response.status === 401 || response.status === 403) {
              setMessage("Sign in with access to this app to continue.");
              client?.postMessage({ id });
              return;
            }
            throw new Error();
          }
          const reply: RelayReply = await response.json();
          if (signal.aborted || client !== port) return;
          setMessage("");
          if (navigate) {
            const html = appDocument(path, reply);
            port?.close();
            port = undefined;
            setPage({ html, key: ++key });
          } else client?.postMessage({ id, reply });
          return;
        }
      } catch {
        if (signal.aborted) return;
        client?.postMessage({ id });
        setMessage(method === "GET" ? "Couldn’t reach this app. Try reloading." :
          "No confirmed response. Reload to check the app before submitting again.");
      }
    }

    function connect(event: MessageEvent) {
      if (port || event.source !== frame.current?.contentWindow || event.origin !== "null" ||
          event.data !== "app-ready" || event.ports.length !== 1) return;
      const client = port = event.ports[0];
      client.onmessage = ({ data }) => {
        if (!data || typeof data !== "object" || !Number.isSafeInteger(data.id)) return;
        if (queued >= 32) return client.postMessage({ id: data.id });
        queued++;
        tail = tail.then(() => send(data, client)).finally(() => { queued--; });
      };
    }
    window.addEventListener("message", connect);
    void send({ path: "/", method: "GET", body: "", navigate: true });
    return () => {
      controller.abort();
      port?.close();
      window.removeEventListener("message", connect);
    };
  }, [jobId]);

  return <main className="flex h-dvh flex-col">
    <header className="flex items-center gap-4 px-4 py-2 text-sm">
      <Link href="/devices" className="flex items-center gap-2"><ArrowLeft size={16} />Devices</Link>
      <span className="text-fg-muted">Device app</span>
      <span role="status" className="ml-auto text-fg-muted">{message}</span>
      <button type="button" className="sy-button" onClick={() => location.reload()} aria-label="Reload app"><RefreshCw size={16} /></button>
    </header>
    {page && <iframe key={page.key} ref={frame} title="Device app" sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer" className="w-full flex-1 border-none bg-white" srcDoc={page.html} />}
  </main>;
}
