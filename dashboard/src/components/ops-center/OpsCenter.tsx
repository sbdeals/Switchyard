"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { ToolSection } from "@/components/platform/ToolSection";
import { ApiError, apiFetch } from "@/lib/api-client";
import type { OpsAction, OpsOverview, PlaybookResult } from "@/lib/ops-center/model";
import { ActionHistory, HealthFilters, PlaybookDialog, ServiceHealth, type Filter, type Preview } from "./Health";
import { Digest, Goals } from "./Reports";

const endpoint = "/api/ops-center";
const priority = { red: 0, amber: 1, green: 2 };

async function readOverview(signal?: AbortSignal): Promise<OpsOverview> {
  const response = await apiFetch(endpoint, { cache: "no-store", signal, redirect: "error" });
  return response.json();
}

async function post(action: OpsAction): Promise<PlaybookResult | undefined> {
  const response = await apiFetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(action),
    redirect: "error",
  });
  const { result } = await response.json() as { result?: PlaybookResult };
  if (action.action === "playbook" && (
    result?.serviceId !== action.serviceId || result.playbook !== action.playbook ||
    result.dryRun !== action.dryRun || !result.message
  )) throw new Error("Could not verify the result.");
  return result;
}

export function OpsCenter() {
  const [data, setData] = useState<OpsOverview>();
  const [updated, setUpdated] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(false);

  const reportError = useCallback((cause: unknown, fallback: string) => {
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
      setData(undefined);
      setUpdated("");
      setNotice("");
      setError(cause.status === 401 ? "Your session expired. Sign in again." : "Ask an owner or admin for access.");
    } else {
      setError(fallback);
    }
  }, []);

  const showOverview = useCallback((overview: OpsOverview) => {
    setData(overview);
    setUpdated(new Date().toLocaleTimeString());
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readOverview(signal)
      .then((overview) => { if (!signal.aborted) showOverview(overview); })
      .catch((cause) => { if (!signal.aborted) reportError(cause, "Could not load service health. Try refreshing."); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [showOverview, reportError]);

  async function request(action?: OpsAction) {
    if (pending.current || busy) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action) {
        const result = await post(action);
        if (result?.dryRun) {
          const card = data?.cards.find((card) => card.serviceId === result.serviceId);
          const option = card?.playbooks.find((option) => option.id === result.playbook);
          if (!card || !option) throw new Error("Refresh before continuing.");
          setPreview({ serviceId: card.serviceId, name: card.name, option, message: result.message });
          return;
        }
        setPreview(undefined);
        setNotice(result?.message ?? (action.action === "budgets" ? "Service goals saved." : "Alert acknowledged."));
      }
      await readOverview().then(showOverview, (cause) => {
        // Old service IDs, action options and reports may no longer belong to this account.
        setData(undefined);
        setUpdated("");
        reportError(cause, "Could not refresh service health. Refresh before taking action.");
      });
    } catch (cause) {
      setPreview(undefined);
      reportError(cause, action?.action === "playbook" && !action.dryRun
        ? "We could not confirm the outcome. Check the service and recent actions before trying again."
        : "Could not complete this request. Refresh the page and check your selection.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const cards = data?.cards.filter((card) => filter === "all" || filter === card.health)
    .sort((a, b) => priority[a.health] - priority[b.health]) ?? [];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="sy-muted text-sm">
          {busy ? data ? "Checking your request…" : "Checking service health…" : updated && `Last updated at ${updated}`}
        </p>
        <button type="button" className="sy-button" disabled={busy} onClick={() => request()}>
          <RefreshCw aria-hidden="true" className="size-4" /> Refresh
        </button>
      </div>
      {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}
      {notice && <p role="status" className="text-sm text-[var(--color-ok)]">{notice}</p>}
      {data && (
        <>
          <ToolSection id="health" title="Service health">
            <HealthFilters cards={data.cards} filter={filter} onSelect={setFilter} />
          </ToolSection>
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(20rem,1fr)]">
            <section aria-label="Last 24 hours" className="min-w-0 space-y-4">
              <div>
                <h2 className="text-lg font-semibold">Last 24 hours</h2>
                <p className="sy-muted text-sm">Urgent issues appear first. Select an action to preview it before you confirm.</p>
              </div>
              {cards.length ? (
                <div className="sy-stagger space-y-4">
                  {cards.map((card) => (
                    <ServiceHealth key={card.serviceId} card={card} busy={busy}
                      onPreview={(option) => request({ action: "playbook", serviceId: card.serviceId, playbook: option.id, dryRun: true })} />
                  ))}
                </div>
              ) : (
                <div className="sy-card sy-enter space-y-3 text-sm">
                  <p role="status">{data.cards.length ? "No services match this filter." : "Add an app or database to see how it’s running."}</p>
                  {data.cards.length
                    ? <button type="button" className="sy-button" onClick={() => setFilter("all")}>Show all services</button>
                    : <Link className="sy-button" href="/?tool=deploy" prefetch={false}>Add a service</Link>}
                </div>
              )}
              <ToolSection id="actions" title="Review recent actions" advanced>
                <ActionHistory cards={data.cards} audit={data.audit} />
              </ToolSection>
            </section>
            <div className="min-w-0 space-y-5">
              <ToolSection id="goals" title="Service goals and alerts">
                <Goals alerts={data.alerts} budgets={data.budgets} busy={busy} onChange={request} />
              </ToolSection>
              <ToolSection id="digest" title="Read or copy today’s report" advanced>
                <Digest digest={data.digest} />
              </ToolSection>
            </div>
          </div>
        </>
      )}
      {preview && (
        <PlaybookDialog preview={preview} busy={busy} onCancel={() => setPreview(undefined)}
          onConfirm={() => request({
            action: "playbook", serviceId: preview.serviceId, playbook: preview.option.id, dryRun: false, confirmed: true,
          })} />
      )}
    </div>
  );
}
