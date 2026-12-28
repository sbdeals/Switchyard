"use client";

import { useState } from "react";
import type { About } from "@/agent/lib/about";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { copyText } from "@/agent/components/shell/copy";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { CopyButton, useSavedFlash } from "@/agent/components/service/primitives";
import { Row, Section } from "./Section";

const HOME = "https://github.com/sbdeals/switchyard";
const LINK = "font-medium text-[var(--color-brand)] underline decoration-[var(--color-brand)]/40 underline-offset-[3px] hover:decoration-current";

const MADE_OF = [
  ["Dokploy", "builds and runs your apps", "Apache 2.0", "https://dokploy.com"],
  ["Traefik", "leads visitors to the right app", "MIT", "https://traefik.io/traefik"],
  ["Hermes Agent", "the assistant's memory, planning and computer", "MIT", "https://hermesagent.com"],
  ["Ollama", "runs a model on this computer", "MIT", "https://ollama.com"],
  ["Moonshine", "understands what you say", "MIT", "https://www.moonshine.ai"],
  ["Phonon", "reads answers aloud", "Apache 2.0", "https://huggingface.co/gradium/phonon-31m-en"],
  ["Home Assistant", "lamps, heating, doors", "Apache 2.0", "https://www.home-assistant.io"],
  ["Jellyfin", "films and series", "GNU GPL", "https://jellyfin.org"],
  ["Paperless-ngx", "scans and papers", "GNU GPL", "https://docs.paperless-ngx.com"],
] as const;

const Out = ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to} target="_blank" rel="noreferrer" className={LINK}>{children}</a>;

export function AboutSection() {
  const { data, problem } = useLoad<About>("/api/agent/about", {});
  const { info } = useAssistant();
  return (
    <Section title="About" line="What runs here, and where to get help.">
      <Problem text={problem} />
      {!data ? !problem && <Waiting lines={2} /> : (
        <>
          <Version about={data} />
          <Help about={data} name={info?.name} />
        </>
      )}
      <Row title="Built on the work of others" line="Switchyard is open source, and so are the programs on this list. Claude Code, which you can add, isn't, and some models have rules of their own.">
        <ul className="divide-y divide-[var(--color-border)] text-[13.5px]">
          {MADE_OF.map(([name, what, licence, to]) => (
            <li key={name} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 py-1.5 last:pb-0 sm:grid-cols-[8.5rem_minmax(0,1fr)_auto]">
              <a href={to} target="_blank" rel="noreferrer" className="font-medium hover:text-[var(--color-brand)] hover:underline">{name}</a>
              <span className="max-sm:order-last max-sm:col-span-2 text-[var(--color-fg-muted)]">{what}</span>
              <span className="text-[12.5px] text-[var(--color-fg-subtle)]">{licence}</span>
            </li>
          ))}
        </ul>
      </Row>
    </Section>
  );
}

function Version({ about: { version, desktop } }: { about: About }) {
  const [found, setFound] = useState<{ newest: string; isNewer: boolean }>();
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    setFailed("");
    try {
      setFound(await api("/api/agent/about", { method: "POST" }));
    } catch (error) {
      setFailed(problemText(error));
    } finally {
      setBusy(false);
    }
  };
  const update = `${desktop ? "" : "sudo "}npx switchyard-cli@latest up`;
  return (
    <Row
      title={version === "dev" ? "Switchyard, built from its source" : `Switchyard ${version}`}
      line={found ? (found.isNewer ? `Version ${found.newest} is there. Your apps and everything else stay as they are.` : version === "dev" ? `The newest published version is ${found.newest}.` : "This is the newest version.")
        : "It never looks for a new version by itself, because that would tell somebody outside that you use it."}
      action={!found?.isNewer && <button type="button" disabled={busy} onClick={() => void look()} className={button.plain}>{busy ? "Looking" : "Look for a new version"}</button>}
    >
      {(failed || found?.isNewer) && (
        <div aria-live="polite" className="grid gap-3 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
          <Problem text={failed} />
          {found?.isNewer && (
            <>
              <p>Run this on the computer where Switchyard lives. <Out to={`${HOME}/releases`}>What is new</Out></p>
              <p className="flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg)] py-1.5 pl-3 pr-2 font-mono text-[13px] text-[var(--color-fg)]">
                <span className="overflow-x-auto whitespace-nowrap">{update}</span><CopyButton text={update} />
              </p>
              {desktop && <p>With the desktop app you don&apos;t need this: on Windows it updates itself, on a Mac you <Out to={`${HOME}/releases/latest`}>download it again</Out>.</p>}
            </>
          )}
        </div>
      )}
    </Row>
  );
}

function Help({ about, name }: { about: About; name?: string }) {
  const [copied, flash] = useSavedFlash(1500);
  const details = [`Switchyard ${about.version}`, `Dokploy ${about.engine ?? "unknown"}`, `Docker ${about.docker ?? "unknown"}`, about.computer ?? "computer unknown"].join("\n");
  return (
    <Row
      title="Something doesn't work?"
      line={<>{name ? `Ask ${name} first: it can read the logs of your apps. ` : ""}There are <Out to={`${HOME}/tree/main/docs`}>guides</Out>, and you can <Out to={`${HOME}/issues`}>report a problem</Out>. The details help us then. They hold no names and no passwords.</>}
      action={<button type="button" onClick={() => void copyText(details).then(flash, () => {})} className={button.plain}><span aria-live="polite">{copied ? "Copied" : "Copy the details"}</span></button>}
    />
  );
}
