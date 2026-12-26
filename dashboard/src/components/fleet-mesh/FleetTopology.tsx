import { useEffect, useRef, useState } from "react";
import {
  ArrowDown, ArrowRight, Boxes, Cloud, Globe, House, LockKeyhole, Monitor, Pencil, Plus, Server,
} from "lucide-react";
import { heading, muted, panel, secondary } from "@/components/planner-ui";
import { nodeHealth, type FleetNode, type FleetPlan } from "@/lib/fleet-mesh";
import { cn } from "@/lib/utils";

const machines = {
  "linux-vps": { name: "Linux VPS", icon: Server },
  "docker-host": { name: "Docker host", icon: Boxes },
  "home-server": { name: "Home server", icon: House },
  "mac-mini": { name: "Mac mini · Apple Silicon", icon: Monitor },
};

function Health({ node, now }: { node: FleetNode; now: number | null }) {
  const status = now === null ? null : nodeHealth(node, now);
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium",
      status === "online" ? "text-[var(--color-ok)]" : status === "stale" ? "text-[var(--color-warn)]"
        : status === "offline" ? "text-[var(--color-danger)]" : "text-[var(--color-fg-muted)]")}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {status ?? "Checking"}
    </span>
  );
}

type Link = { peer: string; label: string };

function connections(plan: FleetPlan, focus: FleetNode) {
  const inbound: Link[] = [];
  const outbound: Link[] = [];
  for (const { from, to, port } of plan.grants) {
    const label = port === "*" ? "All ports" : `TCP ${port}`;
    if (to === focus.id || to === "*") inbound.push({ peer: from, label });
    if (from === focus.id || from === "*") outbound.push({ peer: to, label });
  }
  for (const route of plan.routes) {
    if (!route.public) continue;
    const label = `${route.hostname} · ${route.tls ? "HTTPS" : "HTTP"} ${route.port}`;
    if (route.nodeId === focus.id) inbound.push({ peer: plan.connectorId, label });
    if (plan.connectorId === focus.id && route.nodeId !== focus.id) {
      outbound.push({ peer: route.nodeId, label });
    }
  }
  return { inbound, outbound };
}

function Peers({ links, incoming, plan, onSelect }: {
  links: Link[]; incoming: boolean; plan: FleetPlan; onSelect: (id: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <h3 className="text-center text-xs font-semibold tracking-wider text-[var(--color-fg-muted)] uppercase">
        {incoming ? "Incoming from" : "Outgoing to"}
      </h3>
      {!links.length && <p className={cn(muted, "text-center")}>No planned links</p>}
      {links.map(({ peer, label }, index) => {
        const node = plan.nodes.find((item) => item.id === peer);
        if (!node) return (
          <p key={index} className="text-center text-sm text-[var(--color-danger)]">Any node · {label}</p>
        );
        const Icon = node.id === plan.connectorId ? Cloud : machines[node.kind].icon;
        return (
          <button key={index} type="button" onClick={() => onSelect(peer)}
            className={cn(secondary, "flex w-full flex-col items-start gap-1 bg-[var(--color-bg-elevated)] p-3 text-left [overflow-wrap:anywhere]")}>
            <span className="flex max-w-full items-center gap-2">
              <Icon aria-hidden="true" className="size-4 shrink-0 text-[var(--color-teal)]" />
              {node.id}{node.id === plan.connectorId && " · Tunnel"}
            </span>
            <span className="max-w-full font-mono text-xs text-[var(--color-fg-muted)]">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function Connection({ visible }: { visible: boolean }) {
  return (
    <div aria-hidden="true" className={cn("flex items-center justify-center text-[var(--color-teal)]", !visible && "hidden md:invisible md:flex")}>
      <span className="hidden w-full border-t border-dashed md:block" />
      <ArrowRight className="hidden size-5 shrink-0 md:block" />
      <ArrowDown className="size-5 md:hidden" />
    </div>
  );
}

export function FleetTopology({ plan, selected, onSelect, onEdit }: {
  plan: FleetPlan; selected: FleetNode; onSelect: (id: string) => void; onEdit: (id: string | null) => void;
}) {
  const [now, setNow] = useState<number | null>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  function followPeer(id: string) {
    onSelect(id);
    window.requestAnimationFrame(() => selectedHeading.current?.focus());
  }
  useEffect(() => {
    // Wait for hydration so a heartbeat crossing a threshold cannot change server markup.
    const update = () => setNow(Date.now());
    const initial = window.setTimeout(update, 0);
    const interval = window.setInterval(update, 30_000);
    return () => { window.clearTimeout(initial); window.clearInterval(interval); };
  }, []);
  const { inbound, outbound } = connections(plan, selected);
  const { name, icon: Icon } = machines[selected.kind];
  const routes = plan.routes.filter((route) => route.nodeId === selected.id);
  return (
    <div className="space-y-5">
      <section className={panel} aria-label="Traffic around the selected node">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={heading}>Tailnet topology</h2>
          <label className="flex min-w-0 items-center gap-2 text-sm">
            Focus
            <select value={selected.id} onChange={(event) => onSelect(event.target.value)}
              className="min-h-10 min-w-0 rounded-lg border border-[var(--color-border-control)] bg-[var(--color-bg-elevated)] px-2">
              {plan.nodes.map((node) => <option key={node.id} value={node.id}>{node.id}</option>)}
            </select>
          </label>
        </div>
        <p className={muted}>Follow a link to inspect a peer. Traffic flows from incoming to outgoing.</p>
        <div className="mt-4 grid items-center gap-2 rounded-xl bg-[var(--color-bg)] p-3 md:grid-cols-[1fr_5%_1.2fr_5%_1fr] md:p-6"
          style={{ backgroundImage: "radial-gradient(var(--color-canvas-dots) 1px, transparent 1px)", backgroundSize: "16px 16px" }}>
          <Peers links={inbound} incoming plan={plan} onSelect={followPeer} />
          <Connection visible={inbound.length > 0} />
          <div className="min-w-0 space-y-2 rounded-xl border border-[var(--color-brand)] bg-[var(--color-surface)] p-4 text-sm [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Icon className="size-5 text-[var(--color-violet)]" aria-hidden="true" />
              <Health node={selected} now={now} />
            </div>
            <h3 ref={selectedHeading} tabIndex={-1} className="font-semibold" aria-live="polite">{selected.id} · {selected.roles.join(" / ")}</h3>
            <p className={muted}>{name}</p>
            <p className="font-mono text-xs">{selected.hostname} · {selected.tailnetIp}</p>
            {selected.id === plan.connectorId && <p className="text-[var(--color-teal)]">Cloudflared connector</p>}
            {routes.map((route, index) => (
              <p className="flex items-center gap-1.5 text-xs" key={index}>
                {route.public ? <Globe className="size-4 shrink-0" aria-hidden="true" /> : <LockKeyhole className="size-4 shrink-0" aria-hidden="true" />}
                {route.public ? "Public" : "Private"} · {route.kind} · {route.port}
              </p>
            ))}
            <button type="button" className={cn(secondary, "mt-1 w-full")} onClick={() => onEdit(selected.id)}>
              <Pencil className="size-4" aria-hidden="true" /> Edit node
            </button>
          </div>
          <Connection visible={outbound.length > 0} />
          <Peers links={outbound} incoming={false} plan={plan} onSelect={followPeer} />
        </div>
      </section>
      <section className={panel} aria-label="Node inventory">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={heading}>Inventory · {plan.nodes.length}</h2>
          <button type="button" className={secondary} onClick={() => onEdit(null)}>
            <Plus className="size-4" aria-hidden="true" /> Add node
          </button>
        </div>
        <p className={muted}>Health reflects recorded heartbeats. This dry run does not contact your nodes.</p>
        <ul className="mt-3 divide-y divide-[var(--color-border-strong)] text-sm">
          {plan.nodes.map((node) => (
            <li key={node.id} className="grid min-w-0 items-center gap-2 py-3 [overflow-wrap:anywhere] sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1.2fr_1fr_auto]">
              <div><strong>{node.id}</strong><p className={muted}>{machines[node.kind].name}</p></div>
              <div>{node.hostname}<p className="font-mono text-xs">{node.tailnetIp}</p></div>
              <div>{node.roles.join(" / ")}<p className={muted}>{node.cpu} CPU · {node.ramGB} GB RAM · {node.gpuCores} GPU cores</p></div>
              <div>
                <Health node={node} now={now} />
                {node.lastSeen ? <time className="block text-xs text-[var(--color-fg-muted)]" dateTime={node.lastSeen}>{node.lastSeen.replace("T", " ").replace(/(\.\d+)?Z$/, " UTC")}</time> : <p className={muted}>No heartbeat</p>}
              </div>
              <button type="button" aria-label={`Edit node ${node.id}`} className={secondary} onClick={() => onEdit(node.id)}>Edit</button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
