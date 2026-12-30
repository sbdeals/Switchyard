"use client";

import { useState, type FormEvent } from "react";
import { AppWindow, Monitor, Terminal } from "lucide-react";
import type { Controller, ControllerInfo } from "@/agent/lib/computer/settings";
import { api, problemText } from "@/agent/components/shell/api";
import { button, field, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { Choice, Row, Section } from "./Section";
import { Computers } from "./Computers";

const PATH = "/api/agent/computer-use";
const kinds = [
  { id: "computer", label: "Desktop", Icon: Monitor },
  { id: "browser", label: "Browser", Icon: AppWindow },
  { id: "terminal", label: "Terminal", Icon: Terminal },
] as const;

export function ComputerSection() {
  const { data, load, problem, setData } = useLoad<ControllerInfo[]>(PATH, {
    again: (event) => event.type === "settings" && (event.area === "computer-use" || event.area === "computer"),
  });
  const [editing, setEditing] = useState<Controller | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(body: Record<string, unknown>) {
    setError("");
    setBusy(true);
    try {
      setData(await api<ControllerInfo[]>(PATH, { body }));
      setEditing(null);
    } catch (e) {
      setError(problemText(e));
      void load();
    } finally {
      setBusy(false);
    }
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void change({
      action: "connect", controller: editing, name: values.get("device"), origin: values.get("origin"),
      ca: values.get("ca"), token: values.get("token"), consent: values.has("consent"),
    });
  }

  return (
    <Section title="Computer use" line={data?.some((device) => device.taskMode !== undefined)
      ? "Choose how often to approve desktop access. Browser and terminal actions always ask first."
      : "Choose what your assistant can control. An owner or admin must approve each action."}>
      <Computers />
      <Problem text={problem || error} />
      {!data ? !problem && <Waiting lines={1} /> : (
        <>
          {data.map(({ name, controller, revision, taskMode, permissionRevision }) => (
            <Row key={controller} title={<span className="wrap-anywhere">{name}</span>} line={kinds.find(({ id }) => id === controller)?.label} action={
              <button type="button" className={button.plain} disabled={busy} aria-label={`Disconnect ${controller} on ${name}`}
                onClick={() => void change({ action: "disconnect", controller, revision })}>Disconnect</button>
            }>
              {controller === "computer" && taskMode !== undefined && permissionRevision && (
                <Choice
                  label={`Desktop approvals for ${name}`} name="desktop-approval" disabled={busy}
                  value={taskMode ? "task" : "action"}
                  options={[
                    { value: "task", title: "Ask once per task", line: "One approval covers this request. Press Esc to stop while the Windows banner is visible." },
                    { value: "action", title: "Ask before every action", line: "Review each screen read, click and keystroke." },
                  ]}
                  onChange={(value) => void change({ action: "mode", controller, revision, permissionRevision, taskMode: value === "task" })}
                />
              )}
            </Row>
          ))}
          {data.length < kinds.length && (
            <details className="rounded-2xl border border-[var(--color-border)] px-4 py-3" onToggle={(e) => {
              if (!e.currentTarget.open) setEditing(null);
            }}>
              <summary className="cursor-pointer text-sm font-medium">Set up NVIDIA NOCA</summary>
              <p className="mt-3 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">
                Start a <a className="underline underline-offset-2" href="https://docs.nvidia.com/noca/docs/how-it-works/controllers" target="_blank" rel="noreferrer">NOCA controller</a> on a trusted test computer. Choose one type of access at a time.
              </p>
              <div role="group" aria-label="Type of access" className="mt-3 flex flex-wrap gap-2">
                {kinds.filter(({ id }) => !data.some((link) => link.controller === id)).map(({ id, label, Icon }) => (
                  <button type="button" key={id} disabled={busy} aria-pressed={editing === id}
                    className={editing === id ? button.strong : button.plain}
                    onClick={() => { setEditing(id); setError(""); }}>
                    <Icon aria-hidden className="size-4" />{label}
                  </button>
                ))}
              </div>
              {editing && !data.some(({ controller }) => controller === editing) && (
                <form key={editing} method="post" autoComplete="off" onSubmit={connect} className="mt-4">
                  <fieldset disabled={busy} className="grid gap-3 text-[13px]">
                    <label className="grid gap-1">Device name
                      <input name="device" className={field} maxLength={60} placeholder="Test PC" required />
                    </label>
                    <label className="grid gap-1">Controller address
                      <input name="origin" className={field} type="url" placeholder="https://computer.example:8443" required spellCheck={false} />
                    </label>
                    <label className="grid gap-1">Bearer token
                      <input name="token" className={field} type="password" autoComplete="new-password" required />
                    </label>
                    <label className="grid gap-1">CA certificate (PEM)
                      <textarea name="ca" className={field} rows={3} placeholder="-----BEGIN CERTIFICATE-----" required spellCheck={false} />
                    </label>
                    <label className="flex items-start gap-2 leading-relaxed">
                      <input name="consent" type="checkbox" className="mt-1 shrink-0" required />
                      I allow approved actions on this device. Screen contents, web pages or command output may reach my selected AI and appear in chat.
                    </label>
                    <button type="submit" className={`${button.strong} justify-self-start`}>Save connection</button>
                  </fieldset>
                </form>
              )}
            </details>
          )}
          {data.length > 0 && <p className="text-[13px] leading-relaxed text-[var(--color-fg-muted)]">Disconnect to stop requests and cancel pending access. Actions already sent may still finish.</p>}
        </>
      )}
    </Section>
  );
}
