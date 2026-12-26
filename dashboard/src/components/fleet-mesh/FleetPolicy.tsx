import { useId, useState } from "react";
import { CopyBlock, heading, muted, panel, primary, secondary } from "@/components/planner-ui";
import { apiFetch } from "@/lib/api-client";
import { fixFleet, type FleetPlan, type FleetReport } from "@/lib/fleet-mesh";
import { cn } from "@/lib/utils";

export function Configurations({ configs, review }: Pick<FleetReport, "configs"> & { review: () => void }) {
  if (!configs) return (
    <div className={cn(panel, "space-y-3")}>
      <p role="status">Resolve critical policy findings to unlock configurations.</p>
      <button type="button" className={primary} onClick={review}>Review critical findings</button>
    </div>
  );
  return (
    <section className={cn(panel, "space-y-4")}>
      <h2 className={heading}>Configuration preview</h2>
      <p className={muted}>Review the full policy, node tags and public domains before applying anything. Switchyard runs no commands.</p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {configs.hints.map((hint) => <li key={hint}>{hint}</li>)}
      </ul>
      <div className="grid gap-4 lg:grid-cols-2">
        <CopyBlock label="Tailscale policy JSON" text={configs.acl} />
        <CopyBlock label="Cloudflared ingress YAML" text={configs.ingress} />
      </div>
      <CopyBlock label="Setup commands" text={configs.commands.join("\n")} />
    </section>
  );
}

export function PolicyCheck({ report, onFix }: { report: FleetReport; onFix: (plan: FleetPlan) => void }) {
  const [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const id = useId();
  async function check() {
    if (checking) return;
    setChecking(true);
    try {
      const response = await apiFetch("/api/fleet/analyze", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: report.plan }), cache: "no-store", redirect: "error",
      });
      const result: FleetReport = await response.json();
      setStatus(JSON.stringify(result.findings) === JSON.stringify(report.findings)
        ? "Dashboard and local findings agree."
        : "The findings differ. Reload after saving your draft and review the policy again.");
    } catch {
      setStatus("Dashboard check unavailable. The findings below are from the local dry run.");
    } finally {
      setChecking(false);
    }
  }
  return (
    <section className={cn(panel, "space-y-3")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={heading}>Network policy dry run</h2>
        <button type="button" aria-disabled={checking} className={secondary} onClick={check}>Recheck on dashboard</button>
      </div>
      <p className={muted}>The local check runs on every change. Rechecking sends the draft to your dashboard. Neither check contacts fleet nodes.</p>
      <p role="status" className="text-sm">{checking ? "Checking policy…" : status}</p>
      {!report.findings.length ? <p className="text-sm text-[var(--color-ok)]">No policy violations found. Configurations are ready for review.</p> : (
        <ul className="divide-y divide-[var(--color-border-strong)]">
          {report.findings.map((issue, index) => {
            const route = issue.routeIndex === undefined ? undefined : report.plan.routes[issue.routeIndex];
            const grant = issue.grantIndex === undefined ? undefined : report.plan.grants[issue.grantIndex];
            const target = route ? `${route.nodeId}:${route.port}` : grant ? `${grant.from} → ${grant.to}:${grant.port}` : "Ingress";
            return (
              <li key={index} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 basis-72 text-sm">
                  <strong className={issue.severity === "critical" ? "text-[var(--color-danger)]" : "text-[var(--color-warn)]"}>
                    {issue.severity === "critical" ? "Critical" : "Warning"}
                  </strong>
                  <p id={`${id}-issue-${index}`}>{issue.message}</p>
                </div>
                <button type="button" className={secondary} aria-label={`${issue.fix} · ${target}`}
                  aria-describedby={`${id}-issue-${index}`}
                  onClick={() => onFix(fixFleet(report.plan, issue))}>{issue.fix}</button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
