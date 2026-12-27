import { useRef, useState } from "react";
import { ChevronDown, FileBox, Network, Terminal } from "lucide-react";
import { CopyValue } from "@/components/devices/shared";
import type { Endpoint, Protocol } from "@/lib/ai-connections/types";

const starter: Endpoint = { kind: "compatible", name: "", model: "", url: "" };

export function EndpointForm({ initial = starter, busy, close, save }: {
  initial?: Endpoint; busy: boolean; close: () => void;
  save: (input: Endpoint, key?: string) => void;
}) {
  const [fields, setFields] = useState(initial);
  const key = useRef<HTMLInputElement>(null);
  const ollama = fields.kind === "ollama";
  function update(changes: Partial<Endpoint>) {
    if (key.current && (changes.url !== undefined || changes.kind)) key.current.value = "";
    setFields(current => ({ ...current, ...changes }));
  }
  return (
    <form className="space-y-3" method="post" autoComplete="off"
      onSubmit={event => {
        event.preventDefault();
        const secret = key.current?.value;
        if (key.current) key.current.value = "";
        save({ kind: fields.kind, url: fields.url.trim(), name: fields.name.trim(), model: fields.model.trim() }, secret || undefined);
      }}>
      <fieldset className="space-y-3" disabled={busy}>
        <legend className="sy-muted mb-3">Save a workspace connection. Testing it and choosing it for chats are separate steps.</legend>
        <label className="sy-label">Protocol
          <select className="sy-field mt-1.5 min-h-11 text-base sm:text-sm" value={fields.kind}
            onChange={event => update({ kind: event.target.value as Protocol })}>
            <option value="compatible">OpenAI-compatible</option>
            <option value="ollama">Ollama</option>
            <option value="messages">Anthropic-compatible</option>
          </select>
        </label>
        <label className="sy-label">Server address
          <input className="sy-field mt-1.5 min-h-11 text-base sm:text-sm" value={fields.url} type="url" maxLength={2048} required
            placeholder={ollama ? "http://127.0.0.1:11434" : "https://models.example.com/v1"}
            onChange={event => update({ url: event.target.value })} />
        </label>
        <p className="sy-muted text-xs">Use a trusted base URL reachable from the dashboard. In Docker, 127.0.0.1 is inside the container.</p>
        <label className="sy-label">Model ID
          <input className="sy-field mt-1.5 min-h-11 text-base sm:text-sm" value={fields.model} required maxLength={256} spellCheck={false}
            placeholder={ollama ? "llama3.2:latest" : "local-model"} onChange={event => update({ model: event.target.value })} />
        </label>
        <label className="sy-label">Display name
          <input className="sy-field mt-1.5 min-h-11 text-base sm:text-sm" value={fields.name} required maxLength={80}
            placeholder="Office workstation" onChange={event => update({ name: event.target.value })} />
        </label>
        <label className="sy-label">API key <span className="text-fg-muted">(optional)</span>
          <input className="sy-field mt-1.5 min-h-11 text-base sm:text-sm" type="password" ref={key} autoComplete="new-password" maxLength={4096} />
        </label>
        <p className="sy-muted text-xs">Keys are encrypted at rest. A key requires HTTPS or loopback and is cleared when you change the address or protocol.</p>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="sy-primary min-h-11">Save connection</button>
          <button className="sy-button min-h-11" type="button" onClick={close}>Cancel</button>
        </div>
      </fieldset>
    </form>
  );
}

const summary = "flex cursor-pointer list-none items-center gap-2 py-3 font-medium [&::-webkit-details-marker]:hidden";
const icon = "size-4 shrink-0 text-brand";
const chevron = "ml-auto size-4 text-fg-muted transition-transform group-open:rotate-180";

export function Guides() {
  return (
    <div className="divide-y divide-border text-sm">
      <details className="group">
        <summary className={summary}><FileBox aria-hidden className={icon} />Load a GGUF file<ChevronDown aria-hidden className={chevron} /></summary>
        <div className="space-y-2 pb-3 text-fg-muted">
          <p>Install llama.cpp on the computer with your model. Open a terminal there and run this with a trusted file.</p>
          <CopyValue label="GGUF command" value={'switchyard ai load "my-model.gguf"'} />
          <p>Leave the terminal open, then choose Discover. The model listens on loopback at port 8080. For a remote or containerized dashboard, share it through a paired device.</p>
        </div>
      </details>
      <details className="group">
        <summary className={summary}><Terminal aria-hidden className={icon} />Use a subscription<ChevronDown aria-hidden className={chevron} /></summary>
        <ol className="list-decimal space-y-2 pb-3 pl-5 text-fg-muted">
          <li>Sign in to Codex CLI, Claude Code or Gemini CLI in an isolated account with tools disabled. Keep this account separate from your apps and dashboard secrets.</li>
          <li>On the dashboard server, put the trusted launcher named <code>codex</code>, <code>claude</code> or <code>gemini</code> in a protected folder. Follow the isolation guide in <code>dashboard/AGENT_RUNTIME.md</code>.</li>
          <li>Set <code>SWITCHYARD_AGENT_CLI_DIR</code> to that absolute folder and <code>SWITCHYARD_AGENT_CLI_USER_ID</code> to the owner’s Dokploy user ID. Only this user can invoke the CLI.</li>
          <li>Restart the dashboard and choose Discover to find the CLI. A separate test checks the login and may use credits.</li>
        </ol>
      </details>
      <details className="group">
        <summary className={summary}><Network aria-hidden className={icon} />Use another computer<ChevronDown aria-hidden className={chevron} /></summary>
        <p className="pb-3 text-fg-muted"><a href="#machines" className="underline underline-offset-2">Pair a computer</a> with local AI enabled. Choose Share capacity for a project, then open that project’s model settings and choose Discover.</p>
      </details>
    </div>
  );
}
