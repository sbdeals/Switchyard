"use client";

import { useEffect, useState } from "react";
import { useDirtyGuard } from "@/components/DirtyGuard";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { Application } from "@/lib/dokploy";
import {
  DEFAULT_HEALTH_CHECK, parseHealthCheck, type HealthCheckView, type HealthSample,
} from "@/lib/health-checks";
import { Btn, Field, inputCls } from "./primitives";

const endpoint = "/api/services/health-check";
const message = (error: unknown) => error instanceof ApiError ? error.message : "Could not reach the dashboard.";
const reading = (sample: HealthSample) =>
  `${sample.status ? `HTTP ${sample.status}` : "No response"} · ${sample.latencyMs} ms · ${new Date(sample.at).toLocaleTimeString()}`;

function useHealthCheck({ appName, id }: Application) {
  const [view, setView] = useState<HealthCheckView>();
  const [error, setError] = useState("");
  useEffect(() => {
    const event = "health-check:" + id;
    const query = new URLSearchParams({ app: appName, serviceId: id });
    let controller: AbortController;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      clearTimeout(timer);
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const res = await apiFetch(endpoint + "?" + query, { cache: "no-store", signal });
        const next: HealthCheckView = await res.json();
        if (signal.aborted) return;
        setView(next);
        setError("");
        if (next.config) timer = setTimeout(load, 15_000);
      } catch (error) {
        if (signal.aborted) return;
        setError(message(error));
        if (error instanceof ApiError && [401, 403].includes(error.status)) setView(undefined);
        else timer = setTimeout(load, 30_000);
      }
    }
    void load();
    window.addEventListener(event, load);
    return () => {
      window.removeEventListener(event, load);
      controller.abort();
      clearTimeout(timer);
    };
  }, [appName, id]);
  return { view, error, setView };
}

export function HealthCheckPill({ service }: { service: Application }) {
  const { view, error } = useHealthCheck(service);
  if (!view?.config) return null;
  const label = error || view.paused ? "Paused" : !view.last ? "Checking" :
    view.last.ok ? "Healthy" : view.failures >= view.config.failureThreshold ? "Unhealthy" : "Degraded";
  const color = label === "Healthy" ? "text-[var(--color-ok)]" : label === "Unhealthy"
    ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]";
  return (
    <span title={error || (view.last ? reading(view.last) : "Waiting for the first check")}
      className={`rounded-full bg-current/10 px-2 py-0.5 text-[11px] font-medium ${color}`}>
      {label}
    </span>
  );
}

export function HealthCheckSettings({ service }: { service: Application }) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
      onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
      <summary className="cursor-pointer text-sm font-semibold">Continuous health checks</summary>
      {opened && <HealthCheckEditor service={service} />}
    </details>
  );
}

function HealthCheckEditor({ service }: { service: Application }) {
  const { view, error: loadError, setView } = useHealthCheck(service);
  const [draft, setDraft] = useState<HealthCheckView["config"]>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [test, setTest] = useState<HealthSample>();
  const current = view?.config ?? DEFAULT_HEALTH_CHECK;
  const values = draft ?? current;
  const dirty = JSON.stringify(values) !== JSON.stringify(current);
  useDirtyGuard("Continuous health checks", dirty);
  const valid = !!parseHealthCheck(values);
  function edit(change: Partial<typeof values>) {
    setDraft({ ...values, ...change });
    setError("");
    setTest(undefined);
  }
  async function submit(action: "save" | "disable" | "probe") {
    setBusy(true);
    setError("");
    setTest(undefined);
    try {
      const response = await apiFetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceId: service.id, app: service.appName, action,
          config: action === "disable" ? undefined : values }),
      });
      if (action === "probe") setTest(await response.json());
      else {
        setView(await response.json());
        setDraft(null);
        window.dispatchEvent(new Event("health-check:" + service.id));
      }
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  if (!view) return <p className="mt-3 text-xs" role="status">{loadError || "Loading checks…"}</p>;
  return (
    <fieldset disabled={busy} className="mt-4 space-y-3 text-xs text-[var(--color-fg-muted)]">
      <p>{view.port ? `Check HTTP on internal port ${view.port}. A 2xx response passes.` :
        "Set PORT or add a domain with a container port to enable checks."}</p>
      <Field label="Health path" hint="GET · no query or redirects">
        <input className={inputCls} value={values.path} maxLength={256} onChange={e => edit({ path: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        {([
          ["intervalSec", "Interval (s)", 15, 3600, 15],
          ["timeoutMs", "Timeout (ms)", 100, 10000, 1],
          ["failureThreshold", "Failures", 1, 20, 1],
        ] as const).map(([key, label, min, max, step]) => (
          <Field key={key} label={label}>
            <input className={inputCls} type="number" min={min} max={max} step={step} value={values[key] || ""}
              onChange={e => edit({ [key]: Number(e.target.value) })} />
          </Field>
        ))}
      </div>
      <Field label="After consecutive failures">
        <select value={values.policy} className={inputCls}
          onChange={e => edit({ policy: e.target.value === "restart" ? "restart" : "alert" })}>
          <option value="alert">Alert only</option>
          <option value="restart">Alert and restart</option>
        </select>
      </Field>
      <p>Alerts appear in Ops and trigger subscribed project webhooks. Owners and admins can save a policy that continues after sign-out.</p>
      {values.policy === "restart" && <p>Restart rolls the running replicas once per outage, at most every five minutes. It may briefly interrupt traffic.</p>}
      {!valid && <p role="alert">Use a simple path starting with /, interval 15–3600 in steps of 15, timeout 100–10000 and 1–20 failures.</p>}
      {view.paused && <p role="status">Checks paused. Verify collector access, the running application and its port, then save again.</p>}
      <div className="flex flex-wrap gap-2">
        <Btn primary disabled={!valid || !view.port || (!!view.config && !dirty && !view.paused)}
          onClick={() => submit("save")}>{view.config ? "Save changes" : "Enable checks"}</Btn>
        <Btn disabled={!valid || !view.port} onClick={() => submit("probe")}>Probe now</Btn>
        {view.config && <Btn onClick={() => submit("disable")}>Disable</Btn>}
      </div>
      <div role="status" className="space-y-1">
        {busy && <p>Checking…</p>}
        {test && <p>Test · {reading(test)}</p>}
        {view.config && <p>{view.last ? `Last check · ${reading(view.last)}` : "Waiting for the first check…"}
          {view.failures > 0 && ` · ${view.failures} consecutive failures`}{view.restart && ` · Restart ${view.restart}`}</p>}
        {(error || loadError) && <p className="text-[var(--color-danger)]">{error || loadError}</p>}
      </div>
    </fieldset>
  );
}
