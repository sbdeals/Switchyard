"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { AgentKey, Agents } from "@/agent/lib/gateway/keys";
import { PROGRAMS, setupFor, tunnelLine, worksOnlyHere, type System } from "@/agent/lib/gateway/programs";
import { button, Problem } from "@/agent/components/shell/panel-ui";
import { forPrograms } from "@/agent/lib/own-address";
import { cn } from "@/agent/lib/utils";
import { FieldToCopy, ToCopy } from "./ToCopy";
import { WayIn } from "./WayIn";

export interface Made { agent: AgentKey; key: string }

const BRIDGE = "https://github.com/sbdeals/switchyard/tree/main/mcp/agent";
const text = "text-[14px] leading-relaxed";
const quiet = "text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]";
export const link = "text-[var(--color-fg)] underline decoration-[var(--color-border-control)] underline-offset-4 hover:decoration-[var(--color-fg)]";

/**
 * What to copy, where to put it, and the moment it comes in. The key is only in
 * the memory of this page: once this is closed, nobody can show it again.
 */
export function ComesIn({ made: { agent, key }, all, onNewKey, onClose }: { made: Made; all: Agents; onNewKey: () => void; onClose: () => void }) {
  const [system, setSystem] = useState<System>(() => (navigator.userAgent.includes("Windows") ? "windows" : "unix"));
  const [tunnel, setTunnel] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const now = all.agents.find(({ id }) => id === agent.id);
  const here = !!now?.lastUsedAt;
  const { kind } = agent;
  const who = kind === "other" ? agent.name : PROGRAMS.find((program) => program.kind === kind)!.name;

  const { hostname, port } = window.location;
  const origin = forPrograms(window.location.origin);
  const onlyHere = worksOnlyHere(origin);
  const server = onlyHere ? all.host : hostname;
  const itsPort = all.listens?.port ?? Number(port || 80);
  const address = `${tunnel ? `http://localhost:${itsPort}` : origin}/api/agent/mcp`;
  const setup = setupFor(kind, address, key, system);
  const terminal = system === "windows" ? "PowerShell" : "the terminal";
  const where = tunnel ? "on the other computer" : onlyHere ? "on this computer" : "on the computer where it runs";
  const [reach, other] = tunnel ? [onlyHere ? "It runs on this computer after all?" : "This way is encrypted.", "Show the way without the detour"]
    : onlyHere ? [all.listens?.onlyHere ? "Switchyard only listens on its own computer, so the address works nowhere but here." : "The address works on this computer only.", `${who} runs on another one`]
    : origin.startsWith("http:") ? ["The address works wherever this page opens. The way there isn't encrypted, so somebody in the same network could read the key.", "Take an encrypted way"]
    : ["The address works wherever this page opens."];

  return (
    <div className={cn("rounded-2xl border bg-[var(--color-surface)] px-4 pb-5 pt-4 transition-colors duration-700 sm:px-5", here ? "border-[var(--color-brand)]/60" : "border-[var(--color-border)]")}>
      <WayIn name={agent.name} state={!now ? "closed" : here ? "open" : "waiting"} />
      <div role="status" className="mt-3">
        <h3 ref={heading} tabIndex={-1} className="display text-[26px] outline-none">
          {!now ? `The key of ${agent.name} was taken back` : here ? `${now.name} is here` : `Show ${who} the way in`}
        </h3>
      </div>
      {!now ? <button type="button" onClick={onClose} className={cn(button.plain, "mt-4")}>Close</button> : here ? (
        <div className="mt-2.5 grid gap-2.5">
          <p className={text}>Ask it there: “What is running on my Switchyard?”</p>
          <p className={quiet}>
            {agent.access === "work" ? "What needs your OK waits for you under " : "What it looks at is written down under "}
            <Link href="/agent/activity" className={link}>Activity</Link>{agent.access === "work" ? ", and so does the list of everything it did." : ". Turn on “Show what they looked at” there."}
          </p>
          <div className="mt-1.5"><button type="button" onClick={onClose} className={button.strong}>Done</button></div>
        </div>
      ) : (
        <div className="mt-3.5 grid gap-4">
          {all.wrongKeyAt !== null && all.wrongKeyAt > agent.createdAt && <Problem text={`A connection used an invalid key. If that was ${who}, check the Authorization header in its settings.`} />}
          {tunnel && (
            <div className="grid gap-2.5">
              <p className={text}>
                {all.listens?.onlyHere && "Switchyard only listens on its own computer, and that stays so. "}
                First open an encrypted way to Switchyard: paste this into {terminal} on the other computer. Put the name you sign in with on Switchyard&apos;s computer in place of “you”{server ? "" : ", and its address in place of “your-server”"}.
              </p>
              <ToCopy value={tunnelLine(itsPort, server)} action="Copy this line" />
              <p className={quiet}>
                If SSH asks you to trust this computer, verify its fingerprint first. Leave that window open as long as {who} needs access.
              </p>
            </div>
          )}
          {setup ? (
            <>
              {kind === "claude-code" ? (
                <p className={text}>For a new connection, run this command in {terminal} {where}. It includes your key, so keep your shell history private.</p>
              ) : (
                <p className={text}>
                  Open or create <Code>{setup.file}</Code> {where}.{" "}
                  {kind === "codex"
                    ? "For a new connection, add this section once at the end of the file. If you set CODEX_HOME, use config.toml there."
                    : "Use the full example for an empty file. Otherwise add the switchyard entry under mcpServers and keep the other settings."}
                </p>
              )}
              <p className={quiet}>
                Already connected? Update only the address and Authorization header in the existing entry{kind === "claude-code" && <> in <Code>{setup.file}</Code></>}. Keep your tool permissions and approval settings.
              </p>
              <ToCopy value={setup.value} action={kind === "claude-code" ? "Copy command" : "Copy settings"} system={system} onSystem={setSystem} />
              <p className={quiet}>Restart {who} and review any permission requests it shows you.</p>
            </>
          ) : (
            <>
              <p className={text}>{kind === "t3-code" ? "In T3 Code, open Settings, then Tools, and add a server." : `In ${who}, add a connection under “MCP servers” or “Connectors”.`}</p>
              <p className={quiet}>For an existing connection, update only the address and Authorization header. Keep your tool permissions and approval settings.</p>
              <dl className="grid gap-2">
                <FieldToCopy name="Name" value="switchyard" />
                <FieldToCopy name="Address" value={address} />
                <FieldToCopy name="Header" value="Authorization" />
                <FieldToCopy name="Its value" value={`Bearer ${key}`} />
              </dl>
              {kind === "t3-code"
                ? <p className={quiet}>Mark the value as Secret, so that T3 Code locks it away. It counts from your next conversation there. Claude Code and Codex keep their own settings inside T3 Code: if they are in already, they need nothing here.</p>
                : <p className={quiet}>If it asks for a type, choose “Streamable HTTP”, or just “HTTP”. Some assistants can only start a program on their own computer. For them there is <a href={BRIDGE} target="_blank" rel="noreferrer" className={link}>a small bridge</a>.</p>}
            </>
          )}
          <p className={quiet}>
            Its key is in there and is shown only now. {reach}{" "}
            {other && <button type="button" onClick={() => setTunnel(!tunnel)} className={link}>{other}</button>}
          </p>
          <details className="rounded-xl border border-[var(--color-rule)] px-3.5 py-2.5">
            <summary className="cursor-pointer text-[13.5px] text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]">Nothing happens?</summary>
            <ul className={cn(quiet, "mt-2.5 grid gap-2.5 pb-1")}>
              {kind === "claude-code" && <li>“Command not found” can mean Claude Code is missing or your terminal needs a restart.</li>}
              {kind === "gemini-cli" && <li>Use a project folder you already trust. Review folder trust separately from tool permissions.</li>}
              <li>If a different server already uses the name “switchyard”, keep it and choose another name for this connection.</li>
              <li>Check the address and the full Authorization header, then restart {who}.</li>
              {tunnel
                ? <li>The first line says “Connection refused”? Then nobody can sign in to Switchyard&apos;s computer over SSH yet. On a Mac, turn on “Remote Login” there, under System Settings, General, Sharing.</li>
                : onlyHere && <li>You opened an SSH tunnel to see this page? Then {who} needs it as well, for as long as it works here.</li>}
              <li>You lost it, or somebody else saw it? <button type="button" onClick={onNewKey} className={link}>Make a new key</button>. This one stops working then.</li>
            </ul>
          </details>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <button type="button" onClick={onClose} className={button.plain}>Close</button>
            <p className="text-[13px] text-[var(--color-fg-subtle)]">This page notices by itself when it comes in.</p>
          </div>
        </div>
      )}
    </div>
  );
}

const Code = ({ children }: { children: string }) => <code className="break-all rounded bg-[var(--color-code-bg)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--color-fg)]">{children}</code>;
