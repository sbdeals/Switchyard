"use client";

import { useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Bot, Check, Copy, Plug, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useDialogFocus } from "@/components/use-focus-trap";
import { inputCls, useSavedFlash } from "@/components/service/primitives";
import type { ProjectNode } from "@/lib/dokploy";
import { nextTabIndex } from "@/lib/tab-navigation";
import { cn } from "@/lib/utils";
import { glide } from "@/lib/motion";

// Only public commands belong here. The local CLI loads credentials at runtime.
const jsonConfig = `{
  "mcpServers": {
    "switchyard": {
      "command": "switchyard",
      "args": ["mcp", "serve"]
    }
  }
}`;

const clients = [
  {
    id: "codex",
    name: "Codex",
    cli: { label: "OpenAI Codex CLI", text: "codex mcp add switchyard -- switchyard mcp serve" },
    path: "~/.codex/config.toml",
    config: `[mcp_servers.switchyard]
command = "switchyard"
args = ["mcp", "serve"]`,
  },
  {
    id: "claude",
    name: "Claude Code",
    cli: { label: "Claude Code CLI", text: "claude mcp add --scope user switchyard -- switchyard mcp serve" },
    path: ".mcp.json (project)",
    config: jsonConfig,
  },
  {
    id: "cursor",
    name: "Cursor",
    path: "~/.cursor/mcp.json",
    config: jsonConfig,
  },
];

export function ConnectAgent({ launch = 0, simple = false, projects = [] }: {
  launch?: number;
  simple?: boolean;
  projects?: ProjectNode[];
}) {
  const [manual, setManual] = useState(false);
  const [dismissed, setDismissed] = useState(0);
  const open = manual || (launch > 0 && launch !== dismissed);
  const id = useId();

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setManual(true)}
        title="Set up an MCP client"
        hidden={simple}
        className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-border-strong px-3 py-2 text-xs font-medium text-fg-muted hover:bg-surface hover:text-fg max-lg:min-h-10"
      >
        <Plug aria-hidden="true" className="size-3.5" /> Connect AI agent
      </button>
      {open && <ConnectDialog id={id} projects={projects} onClose={() => {
        setManual(false);
        setDismissed(launch);
      }} />}
    </>
  );
}

function ConnectDialog({ id, projects, onClose }: { id: string; projects: ProjectNode[]; onClose: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  const [selected, setSelected] = useState(0);
  const [scoped, setScoped] = useState(true);
  const client = clients[selected];

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center p-4">
      <div className="sy-overlay absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div
        ref={ref}
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-access`}
        className="sy-enter relative flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-2xl max-lg:[&_button]:min-h-10"
      >
        <div className="flex items-center justify-between gap-3 px-4 pt-4 sm:px-5">
          <h2 id={`${id}-title`} className="flex items-center gap-2 text-base font-semibold">
            <Bot aria-hidden="true" className="size-5 text-[var(--color-brand)]" /> Connect AI agent
          </h2>
          <button type="button" onClick={onClose} aria-label="Close agent setup" className="rounded-lg p-2 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] max-lg:min-w-10">
            <X aria-hidden="true" className="mx-auto size-4" />
          </button>
        </div>
        <div role="group" aria-label="Access level" className="mx-4 mt-3 grid grid-cols-2 gap-2 sm:mx-5">
          {[
            { label: "Scoped access", limited: true, Icon: ShieldCheck },
            { label: "Full access", limited: false, Icon: ShieldAlert },
          ].map(({ label, limited, Icon }) => (
            <button type="button" key={label} aria-pressed={scoped === limited} onClick={() => setScoped(limited)}
              className={cn("flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-xs font-medium",
                scoped !== limited ? "border-border-strong text-fg-muted hover:bg-surface" :
                  limited ? "border-brand bg-surface text-brand" : "border-warn bg-[var(--color-warn-soft)] text-[var(--color-warn)]")}>
              <Icon aria-hidden="true" className="size-4" /> {label}
            </button>
          ))}
        </div>
        <div
          role="tablist"
          aria-label="MCP client"
          onKeyDown={(event) => {
            const next = nextTabIndex(event.key, selected, clients.length);
            if (next === null) return;
            event.preventDefault();
            setSelected(next);
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}
          className="mx-4 mt-3 flex rounded-lg border border-[var(--color-border-strong)] p-0.5 sm:mx-5"
        >
          {clients.map(({ id: key, name }, index) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`${id}-${key}`}
              data-autofocus={index === selected || undefined}
              aria-controls={`${id}-panel`}
              aria-selected={index === selected}
              tabIndex={index === selected ? 0 : -1}
              onClick={() => setSelected(index)}
              className={cn(
                "relative flex-1 rounded-md px-1 py-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)]",
                index === selected
                  ? "text-white"
                  : "text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
              )}
            >
              {index === selected && (
                <motion.span aria-hidden="true" layoutId={`${id}-selection`} transition={glide}
                  className="absolute inset-0 rounded-md bg-[var(--color-brand-strong)]" />
              )}
              <span className="relative">{name}</span>
            </button>
          ))}
        </div>
        <div
          key={scoped ? "team" : client.id}
          id={`${id}-panel`}
          role="tabpanel"
          aria-labelledby={`${id}-${client.id}`}
          tabIndex={0}
          className="mt-3 space-y-3 overflow-y-auto overscroll-contain px-4 pb-5 text-xs leading-relaxed sm:px-5"
        >
          {scoped ? <ScopedSetup id={id} client={client} projects={projects} /> : <>
            <p id={`${id}-access`} className="flex items-start gap-2 rounded-lg bg-[var(--color-warn-soft)] p-2.5 text-[var(--color-warn)]">
              <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              Only connect agents you trust. They can read secrets, deploy apps and remove services across projects.
            </p>
            <p className="text-[var(--color-fg-muted)]">
              Install the Switchyard CLI on your agent’s PATH and configure your Dokploy account locally.
              Run one command or merge the MCP configuration below, then restart {client.name}.
              Switchyard includes local Docker health, logs and metrics without the Docker MCP Toolkit.
            </p>
            <Snippet label="Switchyard CLI" text={`switchyard mcp --client ${client.id}`} />
            {client.cli && <Snippet {...client.cli} />}
            <Snippet label={client.path} text={client.config} />
            <DockerGatewaySetup client={client} />
          </>}
        </div>
      </div>
    </div>
  );
}

function DockerGatewaySetup({ client }: { client: typeof clients[number] }) {
  const [profile, setProfile] = useState("");
  // Mirror the CLI allowlist before interpolating a profile into a shell command.
  const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(profile);
  const args = ["mcp", "docker-gateway", "--profile", profile];
  const config = client.id === "cursor"
    ? JSON.stringify({ mcpServers: { "switchyard-docker": { command: "switchyard", args } } }, null, 2)
    : `${client.id === "codex" ? "codex mcp add" : "claude mcp add --scope user"} switchyard-docker -- switchyard ${args.join(" ")}`;
  return (
    <details className="rounded-xl border border-border-strong p-3">
      <summary className="cursor-pointer py-1 font-semibold">Optional · Docker MCP Toolkit</summary>
      <div className="mt-2 space-y-2">
        <p className="rounded-lg bg-[var(--color-warn-soft)] p-2.5 text-[var(--color-warn)]">
          Owner only. This separate local connection gives the agent access to the tools in your Docker profile.
          Docker may also let the agent add servers or switch profiles, even with an empty profile.
          Switchyard grants and revocation do not apply. Keep it off teammate devices.
        </p>
        <p className="text-fg-muted">
          Run <code>docker mcp profile list</code> locally and enter a trusted profile ID.
          {" "}{client.id === "cursor" ? "Merge the extra server into your existing configuration" : "Run the generated command"}, then restart {client.name}.
        </p>
        <label className="block">Docker profile ID
          <input className={inputCls} aria-label="Docker profile ID" autoComplete="off" spellCheck={false}
            value={profile} aria-invalid={!!profile && !valid} onChange={(e) => setProfile(e.target.value)} />
          {profile && !valid && <span role="alert" className="text-[var(--color-danger)]">
            Start with a letter or number. Use up to 128 letters, numbers, underscores or hyphens.
          </span>}
        </label>
        {valid && <Snippet key={profile} label={`Docker MCP Toolkit · ${client.cli?.label ?? client.path}`} text={config} />}
      </div>
    </details>
  );
}

const gateway = "http://127.0.0.1:3741/mcp";
const hours = [1, 8, 24, 168, 720];
const resourceId = /^[\w-]{1,128}$/;

function ScopedSetup({ id, client, projects }: { id: string; client: typeof clients[number]; projects: ProjectNode[] }) {
  // Keep names for display only. Commands must be safe to paste in a shell.
  const targets = projects.filter((p) => resourceId.test(p.projectId)).flatMap((p) => [
    ...p.environments.filter((e) => resourceId.test(e.environmentId)).map((e) => ({
      key: `${p.projectId}:${e.environmentId}`,
      label: `${p.name} / ${e.name} (${p.projectId} / ${e.environmentId})`,
      args: `--project=${p.projectId} --environment=${e.environmentId}`,
    })),
    {
      key: `${p.projectId}:`,
      label: `${p.name} / All current and future environments (${p.projectId})`,
      args: `--project=${p.projectId}`,
    },
  ]);
  // Never widen a selected environment to the project when polling changes the tree.
  const [scope, setScope] = useState(projects.length === 1 && targets.length === 2 ? targets[0].key : "");
  const target = targets.find((item) => item.key === scope);
  const [name, setName] = useState("teammate");
  const [operator, setOperator] = useState(false);
  const [ttl, setTtl] = useState(24);
  const validName = /^[a-zA-Z0-9_][\w-]{0,79}$/.test(name);
  const grant = target && validName && hours.includes(ttl)
    ? `switchyard mcp grant --name ${name} ${target.args} --role ${operator ? "operator" : "viewer"} --ttl-hours ${ttl}`
    : null;
  const codex = client.id === "codex";
  const token = client.id === "cursor" ? "${env:SWITCHYARD_MCP_TOKEN}" : "${SWITCHYARD_MCP_TOKEN}";
  return <>
    <p id={`${id}-access`} className="text-fg-muted">
      Only connect agents you trust. Use a separate machine or OS account without access to the owner’s
      Switchyard config, Docker socket or full-access MCP server.
    </p>
    <div className="space-y-2 rounded-xl border border-border-strong p-3">
      <h3 className="font-semibold">1. Owner · Grant access</h3>
      <div className="grid grid-cols-2 gap-2">
        <label className="col-span-2 min-w-0">Project and environment
          <select className={inputCls} aria-label="Project and environment" value={target?.key ?? ""}
            disabled={!targets.length} onChange={(e) => setScope(e.target.value)}>
            <option value="" disabled>{targets.length ? "Choose a scope" : "No projects available"}</option>
            {targets.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
        </label>
        <label className="col-span-2 min-w-0">Grant name
          <input className={inputCls} aria-label="Grant name" value={name} maxLength={80} aria-invalid={!validName}
            onChange={(e) => setName(e.target.value)} />
          {!validName && <span role="alert" className="text-[var(--color-danger)]">Use letters, numbers, underscores or internal hyphens.</span>}
        </label>
        <label className="min-w-0">Role
          <select aria-label="Role" className={inputCls} value={operator ? "operator" : "viewer"}
            onChange={(e) => setOperator(e.target.value === "operator")}>
            <option value="viewer">Viewer</option>
            <option value="operator">Operator</option>
          </select>
        </label>
        <label className="min-w-0">Expires in
          <select aria-label="Expires in" className={inputCls} value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>
            {hours.map((h) => <option key={h} value={h}>{h === 1 ? "1 hour" : h <= 24 ? `${h} hours` : `${h / 24} days`}</option>)}
          </select>
        </label>
      </div>
      <p className="text-fg-muted" aria-live="polite">
        Viewers can inspect services, variable names, topology and deployments in this scope.
        Local Docker checks include container health, uptime, replica counts, CPU and memory.
        Neither role gets logs, secret values or raw Docker access.
        {operator && <strong className="text-[var(--color-warn)]"> Operators also get diagnostics and can start or stop
          services or restart running local containers by exact service ID. This can interrupt traffic.</strong>}
      </p>
      {grant && <>
        <Snippet key={grant} label="Run in the owner’s configured Switchyard CLI" text={grant} />
        <p className="text-fg-muted">The CLI shows the <code>token</code> once. Send it through a secure channel and keep the grant ID for revocation.</p>
      </>}
      <Snippet label="Keep the local gateway running" text="switchyard mcp gateway" />
      <p className="text-fg-muted">Review grants with <code>switchyard mcp grants</code>. Revoke one with <code>switchyard mcp revoke --id GRANT_ID</code>.</p>
    </div>
    <h3 className="font-semibold">2. Teammate · Connect {client.name}</h3>
    <p className="text-fg-muted">
      For a remote gateway, forward port 3741 through an SSH tunnel. Set <code>SWITCHYARD_MCP_TOKEN</code> in the
      agent’s environment. {codex ? "Run this command" : "Install the Switchyard CLI and merge this configuration"}, then
      restart {client.name} and check <code>get_access</code> before calling <code>list_projects</code>.
    </p>
    <Snippet key={client.id} label={codex ? "OpenAI Codex CLI" : client.path} text={codex
      ? `codex mcp add switchyard-team --url ${gateway} --bearer-token-env-var SWITCHYARD_MCP_TOKEN`
      : `{
  "mcpServers": {
    "switchyard-team": {
      "type": "stdio",
      "command": "switchyard",
      "args": ["mcp", "connect", "--url", "${gateway}"],
      "env": { "SWITCHYARD_MCP_TOKEN": "${token}" }
    }
  }
}`} />
  </>;
}

function Snippet({ label, text }: { label: string; text: string }) {
  const preview = useRef<HTMLPreElement>(null);
  const [copied, flash] = useSavedFlash();
  const [failed, setFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFailed(false);
      flash();
    } catch {
      // On HTTP the browser may withhold the clipboard API. Keep keyboard copy usable.
      if (preview.current) window.getSelection()?.selectAllChildren(preview.current);
      setFailed(true);
    }
  }

  return (
    <section>
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="font-medium [overflow-wrap:anywhere]">{label}</h3>
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${label}`}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[var(--color-fg-muted)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-fg)]"
        >
          {copied && !failed ? <Check aria-hidden="true" className="size-3.5 text-[var(--color-ok)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
          Copy
        </button>
      </div>
      <pre ref={preview} className="select-all rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-code-bg)] p-3 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{text}</code></pre>
      <p role="status" className={failed ? "mt-1 text-[var(--color-danger)]" : "sr-only"}>
        {failed ? "Could not copy. Select the text and copy it manually." : copied ? "Copied." : ""}
      </p>
    </section>
  );
}
