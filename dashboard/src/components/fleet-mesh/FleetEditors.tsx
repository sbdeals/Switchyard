import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  FleetInputError, NODE_KINDS, NODE_ROLES, ROUTE_KINDS, parseFleet,
  type FleetGrant, type FleetPlan, type FleetRoute,
} from "@/lib/fleet-mesh";
import { control, heading, muted, panel, primary, secondary } from "@/components/planner-ui";

const fields = "grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3";
const labelClass = "grid min-w-0 gap-1 text-sm font-medium";
const kindNames = {
  "mac-mini": "Mac mini · Apple silicon", "linux-vps": "Linux VPS",
  "docker-host": "Docker host", "home-server": "Home server",
};

function Field({ label, ...props }: ComponentProps<"input"> & { label: string }) {
  return (
    <label className={labelClass}>
      {label}
      <input className={control} required spellCheck={false} {...props} />
    </label>
  );
}

function Choice({ label, children, ...props }: ComponentProps<"select"> & { label: string }) {
  return (
    <label className={labelClass}>
      {label}
      <select className={control} {...props}>{children}</select>
    </label>
  );
}

function Toggle({ label, ...props }: ComponentProps<"input"> & { label: string }) {
  return (
    <label className="flex min-h-10 items-center gap-2 text-sm">
      <input type="checkbox" className="size-4 shrink-0 accent-[var(--color-brand-strong)]" {...props} />
      {label}
    </label>
  );
}

function value(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim();
}

// Form values stay in the editor until the whole proposed plan passes structural validation.
function EditorForm({ children, submit, apply, actions }: {
  children: ReactNode;
  submit: string;
  apply: (data: FormData) => void;
  actions?: ReactNode;
}) {
  const [error, setError] = useState("");
  return (
    <form className="space-y-3" autoComplete="off" method="post" onSubmit={(event) => {
      event.preventDefault();
      setError("");
      try {
        apply(new FormData(event.currentTarget));
      } catch (cause) {
        setError(cause instanceof FleetInputError ? cause.message : "Check the fields and try again.");
      }
    }}>
      {children}
      {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={primary}>{submit}</button>
        {actions}
      </div>
    </form>
  );
}

export function NodeEditor({ plan, selectedId, onChange }: {
  plan: FleetPlan;
  selectedId: string | null;
  onChange: (plan: FleetPlan, selectedId: string) => void;
}) {
  const node = plan.nodes.find(({ id }) => id === selectedId);
  const connector = node?.id === plan.connectorId;
  const heartbeat = useRef<HTMLInputElement>(null);

  function apply(data: FormData) {
    const id = value(data, "id");
    const updated = {
      id,
      kind: value(data, "kind"),
      hostname: value(data, "hostname"),
      tailnetIp: value(data, "ip"),
      roles: NODE_ROLES.filter((role) => data.has(role)),
      cpu: Number(data.get("cpu")),
      ramGB: Number(data.get("ram")),
      gpuCores: Number(data.get("gpu")),
      lastSeen: value(data, "heartbeat") || null,
    };
    const rename = (original: string) => original === node?.id ? id : original;
    const next = parseFleet({
      ...plan,
      nodes: node ? plan.nodes.map((item) => item === node ? updated : item) : [...plan.nodes, updated],
      connectorId: data.has("connector") ? id : rename(plan.connectorId),
      routes: plan.routes.map((route) => ({ ...route, nodeId: rename(route.nodeId) })),
      grants: plan.grants.map((grant) => ({ ...grant, from: rename(grant.from), to: rename(grant.to) })),
    });
    onChange(next, id);
  }

  function remove() {
    const next = parseFleet({
      ...plan,
      nodes: plan.nodes.filter(({ id }) => id !== selectedId),
      routes: plan.routes.filter(({ nodeId }) => nodeId !== selectedId),
      grants: plan.grants.filter(({ from, to }) => from !== selectedId && to !== selectedId),
    });
    onChange(next, next.connectorId);
  }

  return (
    <section className={panel}>
      <h2 className={heading}>{node ? `Edit ${node.id}` : "New node"}</h2>
      <p className={`${muted} mb-4`}>Use lowercase DNS names and a unique Tailscale IPv4 address in 100.64.0.0/10.</p>
      <EditorForm key={node?.id ?? "new-node-draft"} apply={apply} submit={node ? "Update node" : "Add node"}>
        <div className={fields}>
          <Field label="Node ID" name="id" maxLength={32} defaultValue={node?.id} placeholder="mini" />
          <Choice label="Hardware" name="kind" defaultValue={node?.kind}>
            {NODE_KINDS.map((kind) => <option key={kind} value={kind}>{kindNames[kind]}</option>)}
          </Choice>
          <Field label="Hostname" name="hostname" maxLength={253} defaultValue={node?.hostname} placeholder="mini.local" />
          <Field label="Tailnet IP" name="ip" maxLength={15} defaultValue={node?.tailnetIp} placeholder="100.64.0.2" />
        </div>
        <div className={fields}>
          <Field label="CPU cores" name="cpu" type="number" min={1} max={1024} defaultValue={node?.cpu ?? 4} />
          <Field label="RAM (GB)" name="ram" type="number" min={1} max={65536} defaultValue={node?.ramGB ?? 16} />
          <Field label="GPU cores" name="gpu" type="number" min={0} max={65536} defaultValue={node?.gpuCores ?? 0} />
        </div>
        <fieldset>
          <legend className="text-sm font-medium">Roles · select at least one</legend>
          <div className="flex flex-wrap gap-x-5">
            {NODE_ROLES.map((role) => (
              <Toggle key={role} label={role} name={role} defaultChecked={node ? node.roles.includes(role) : role === "app"} />
            ))}
          </div>
          <Toggle label="Use as the Cloudflare connector (requires edge role)" name="connector" disabled={connector} defaultChecked={connector} />
          {connector && <p className={muted}>Choose another edge node as connector before removing this node or its edge role.</p>}
        </fieldset>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-60">
            <Field ref={heartbeat} label="Last heartbeat (UTC, optional)" name="heartbeat" required={false}
              defaultValue={node?.lastSeen ?? ""} maxLength={30} placeholder="2026-01-01T12:00:00Z" />
          </div>
          <button type="button" className={secondary} onClick={() => {
            if (heartbeat.current) heartbeat.current.value = new Date().toISOString();
          }}>Use current time</button>
        </div>
      </EditorForm>
      {node && !connector && (
        <details className="mt-4 border-t border-[var(--color-border-strong)] pt-3">
          <summary className="cursor-pointer py-2 text-sm font-medium text-[var(--color-danger)]">Remove {node.id}</summary>
          <p className={`${muted} mb-2`}>This removes the node and all its routes and grants from the draft.</p>
          <button type="button" onClick={remove} className={secondary}>Confirm removal of {node.id}</button>
        </details>
      )}
    </section>
  );
}

function RouteFields({ plan, route }: { plan: FleetPlan; route?: FleetRoute }) {
  const [publish, setPublish] = useState(route?.public ?? false);
  const [access, setAccess] = useState(Boolean(route?.access));
  return (
    <>
      <div className={fields}>
        <Choice label="Route destination" name="nodeId" defaultValue={route?.nodeId}>
          {plan.nodes.map(({ id }) => <option key={id}>{id}</option>)}
        </Choice>
        <Choice label="Service" name="kind" defaultValue={route?.kind}>
          {ROUTE_KINDS.map((kind) => <option key={kind}>{kind}</option>)}
        </Choice>
        <Field label="Origin port" name="port" type="number" min={1} max={65535} defaultValue={route?.port} />
      </div>
      <Toggle label="Publish through Cloudflare Tunnel" name="public" checked={publish} onChange={(e) => setPublish(e.target.checked)} />
      {publish ? (
        <div className="space-y-2">
          <Field label="Public hostname" name="hostname" maxLength={253} defaultValue={route?.hostname} placeholder="app.example.com" />
          <Toggle label="Require HTTPS to origin" name="tls" defaultChecked={route?.public ? route.tls : true} />
          <Toggle label="Require Cloudflare Access" name="access" checked={access} onChange={(e) => setAccess(e.target.checked)} />
          {access && (
            <>
              <div className={fields}>
                <Field label="Access team name" name="team" maxLength={63} defaultValue={route?.access?.teamName} />
                <Field label="Application AUD (64 lowercase hex digits)" name="aud" minLength={64} maxLength={64} defaultValue={route?.access?.audTag} />
              </div>
              <p className={muted}>Use the public audience identifier. Never paste a token or secret.</p>
            </>
          )}
        </div>
      ) : <p className={muted}>Tailnet only. Grant specific source nodes access below.</p>}
    </>
  );
}

export function PolicyEditor({ plan, onChange }: { plan: FleetPlan; onChange: (plan: FleetPlan) => void }) {
  const [routeIndex, selectRoute] = useState(plan.routes.length ? 0 : -1);
  const [grantIndex, selectGrant] = useState(plan.grants.length ? 0 : -1);
  const routeSelector = useRef<HTMLSelectElement>(null);
  const grantSelector = useRef<HTMLSelectElement>(null);
  const route = plan.routes[routeIndex];
  const grant = plan.grants[grantIndex];

  function applyRoute(data: FormData) {
    const updated = {
      nodeId: value(data, "nodeId"), kind: value(data, "kind"), port: Number(data.get("port")),
      public: data.has("public"), hostname: value(data, "hostname"), tls: data.has("tls"),
      ...(data.has("access") && { access: { teamName: value(data, "team"), audTag: value(data, "aud") } }),
    };
    const routes: unknown[] = [...plan.routes];
    const index = route ? routeIndex : routes.length;
    routes[index] = updated;
    onChange(parseFleet({ ...plan, routes }));
    selectRoute(index);
    if (!route) routeSelector.current?.focus();
  }

  function applyGrant(data: FormData) {
    const port = value(data, "port");
    const updated: FleetGrant = { from: value(data, "from"), to: value(data, "to"), port: port === "*" ? port : Number(port) };
    const grants = [...plan.grants];
    const index = grant ? grantIndex : grants.length;
    grants[index] = updated;
    onChange(parseFleet({ ...plan, grants }));
    selectGrant(index);
    if (!grant) grantSelector.current?.focus();
  }

  return (
    <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
      <section className={panel}>
        <h2 className={heading}>Tunnel routes</h2>
        <p className={muted}>The connector on {plan.connectorId} gets access to published origins automatically.</p>
        <Toggle label="End ingress with a 404 catch-all" checked={plan.final404}
          onChange={(event) => onChange(parseFleet({ ...plan, final404: event.target.checked }))} />
        <Choice label="Route to edit" ref={routeSelector} value={route ? routeIndex : -1} onChange={(e) => selectRoute(Number(e.target.value))}>
          <option value={-1}>+ New route</option>
          {plan.routes.map((r, i) => <option key={i} value={i}>{r.nodeId}:{r.port} · {r.kind} · {r.public ? r.hostname : "Private"}</option>)}
        </Choice>
        <div className="mt-4">
          <EditorForm key={routeIndex} apply={applyRoute} submit={route ? "Update route" : "Add route"}
            actions={route && <button type="button" className={secondary} onClick={() => {
              onChange(parseFleet({ ...plan, routes: plan.routes.filter((_, i) => i !== routeIndex) }));
              selectRoute(-1);
              routeSelector.current?.focus();
            }}>Remove route</button>}>
            <RouteFields plan={plan} route={route} />
          </EditorForm>
        </div>
      </section>
      <section className={panel}>
        <h2 className={heading}>Tailnet grants</h2>
        <p className={`${muted} mb-4`}>Choose a source, destination and TCP port. A wildcard tests the policy and blocks export.</p>
        <Choice label="Grant to edit" ref={grantSelector} value={grant ? grantIndex : -1} onChange={(e) => selectGrant(Number(e.target.value))}>
          <option value={-1}>+ New grant</option>
          {plan.grants.map(({ from, to, port }, i) => <option key={i} value={i}>{from} → {to}:{port}</option>)}
        </Choice>
        <div className="mt-4">
          <EditorForm key={grantIndex} apply={applyGrant} submit={grant ? "Update grant" : "Add grant"}
            actions={grant && <button type="button" className={secondary} onClick={() => {
              onChange(parseFleet({ ...plan, grants: plan.grants.filter((_, i) => i !== grantIndex) }));
              selectGrant(-1);
              grantSelector.current?.focus();
            }}>Remove grant</button>}>
            <div className={fields}>
              {(["from", "to"] as const).map((side) => (
                <Choice key={side} label={side === "from" ? "Grant source" : "Grant destination"} name={side} defaultValue={grant?.[side]}>
                  {plan.nodes.map(({ id }) => <option key={id}>{id}</option>)}
                  <option value="*">* (any node)</option>
                </Choice>
              ))}
              <Field label="TCP port" name="port" pattern="[0-9]{1,5}|\*" maxLength={5} defaultValue={grant?.port} placeholder="5432" />
            </div>
          </EditorForm>
        </div>
      </section>
    </div>
  );
}
