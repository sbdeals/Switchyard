"use client";

import { useEffect, useState } from "react";
import type { About } from "@/agent/lib/about";
import { api, problemText } from "@/agent/components/shell/api";
import { useAssistant } from "@/agent/components/shell/assistant";
import { copyText } from "@/agent/components/shell/copy";
import { button, Problem, Waiting } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { CopyButton, useSavedFlash } from "@/agent/components/service/primitives";
import { Row, Section } from "./Section";
import { ViewPicker } from "./ViewSection";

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
  const [installed, setInstalled] = useState<InstalledVersions>();
  useEffect(() => {
    let mounted = true;
    // Browsers and older preloads only know the running dashboard version.
    void windowsUpdates()?.getVersions?.().then((versions) => {
      if (mounted && versions?.desktop && versions.cli) setInstalled(versions);
    }).catch(() => {});
    return () => { mounted = false; };
  }, []);
  return (
    <Section title="About" line="Default view, updates and help.">
      <div id="view" className="scroll-mt-8">
        <Row title="Default view" line="Choose a view to open it now and remember it on this device.">
          <ViewPicker />
        </Row>
      </div>
      <Problem text={problem} />
      {!data ? !problem && <Waiting lines={2} /> : (
        <>
          <Version about={data} installed={installed} />
          <Help about={data} installed={installed} name={info?.name} />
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

type Channel = "stable" | "beta";
type InstalledVersions = { desktop: string; cli: string };
type WindowsUpdates = {
  getChannel(): Promise<Channel | null>;
  getVersions?(): Promise<InstalledVersions | null>;
  setChannel(channel: Channel): Promise<Channel | null>;
  check(): Promise<boolean>;
  onChange(listener: (channel: Channel) => void): () => void;
};

function windowsUpdates() {
  return (window as Window & { switchyardUpdates?: WindowsUpdates }).switchyardUpdates;
}

/** Only the installed Windows client can change its own update channel. */
export function Version({ about, installed }: { about: About; installed?: InstalledVersions }) {
  const [native, setNative] = useState<{ updates: WindowsUpdates; channel: Channel } | null>();
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState<"check" | "switch">();

  useEffect(() => {
    const updates = windowsUpdates();
    let pending = true;
    const off = updates?.onChange((channel) => {
      // A tray change supersedes an earlier read still in flight.
      pending = false;
      setNative({ updates, channel });
      setFailed("");
    });
    void (updates?.getChannel() ?? Promise.resolve(null)).then((channel) => {
      if (pending) setNative(updates && channel ? { updates, channel } : null);
    }, () => {
      if (pending) setFailed("Couldn’t read the update channel. Reopen Settings to try again.");
    });
    return () => { pending = false; off?.(); };
  }, []);

  if (native === undefined) return failed ? <Problem text={failed} /> : <Waiting lines={2} />;
  if (!native) return <WebVersion about={about} />;
  const { updates, channel } = native;
  const run = async (wanted?: Channel) => {
    setBusy(wanted ? "switch" : "check");
    setFailed("");
    try {
      if (wanted) {
        // The native confirmation may have been cancelled. Use the saved value.
        const saved = await updates.setChannel(wanted);
        if (saved) setNative((current) => current === native ? { updates, channel: saved } : current);
        else setFailed("Couldn’t change the update channel. Try again.");
      } else if (!await updates.check()) {
        setFailed("Couldn’t start the update check. Try again.");
      }
    } catch {
      setFailed(wanted ? "Couldn’t change the update channel. Try again." : "Couldn’t start the update check. Try again.");
    } finally {
      setBusy(undefined);
    }
  };
  const synced = installed && installed.desktop === about.version && installed.cli === about.version;
  return (
    <Row title={installed ? `Switchyard desktop ${installed.desktop}` : `Switchyard dashboard ${about.version}`}
      line={!installed ? "Desktop version unavailable." : synced ? "Desktop, dashboard and CLI in sync" : (
        <span role="status" className="break-words">
          Versions differ. Dashboard {about.version} · Bundled CLI {installed.cli}
        </span>
      )}
      action={<button type="button" disabled={!!busy} onClick={() => void run()} className={button.plain}>{busy === "check" ? "Checking…" : "Check for updates"}</button>}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-rule)] pt-3">
        <span className="text-sm font-medium">Update channel</span>
        <div role="group" aria-label="Update channel" className="inline-flex rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg)] p-1">
          {(["stable", "beta"] as const).map((value) => (
            <button key={value} type="button" aria-pressed={channel === value} disabled={!!busy}
              onClick={() => { if (value !== channel) void run(value); }}
              className="min-h-9 rounded-lg px-4 text-sm font-medium text-[var(--color-fg-muted)] hover:text-[var(--color-fg)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand)] disabled:opacity-60 aria-pressed:bg-[var(--color-brand-strong)] aria-pressed:text-white">
              {value === "stable" ? "Stable" : "Beta"}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-[13px] leading-relaxed text-[var(--color-fg-muted)]">Beta gets features earlier and may be less reliable. Switching to Stable waits for the next stable release.</p>
      <Problem text={failed} />
    </Row>
  );
}

function WebVersion({ about: { version, desktop } }: { about: About }) {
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
  const status = !found ? "This page checks npm for stable releases only when you ask."
    : found.isNewer ? `Stable version ${found.newest} is available.`
    : `The latest stable version is ${found.newest}.`;
  return (
    <Row
      title={version === "dev" ? "Switchyard, built from its source" : `Switchyard dashboard ${version}`}
      line={<>{status}{desktop && " Choose Stable or Beta in the Windows app under Settings → About."}</>}
      action={!found?.isNewer && <button type="button" disabled={busy} onClick={() => void look()} className={button.plain}>{busy ? "Checking" : "Check for stable updates"}</button>}
    >
      {(failed || found?.isNewer) && (
        <div aria-live="polite" className="grid gap-3 text-[13.5px] leading-relaxed text-[var(--color-fg-muted)]">
          <Problem text={failed} />
          {found?.isNewer && (
            <>
              <p>{desktop && "In the desktop app, choose Check for updates under Settings → About. "}To update from the command line, run this on the computer where Switchyard lives. <Out to={`${HOME}/releases/latest`}>What is new</Out></p>
              <p className="flex items-center justify-between gap-3 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-bg)] py-1.5 pl-3 pr-2 font-mono text-[13px] text-[var(--color-fg)]">
                <span className="overflow-x-auto whitespace-nowrap">{update}</span><CopyButton text={update} />
              </p>
            </>
          )}
        </div>
      )}
    </Row>
  );
}

export function versionDetails(dashboard: string, installed?: InstalledVersions) {
  const lines = [`Switchyard dashboard ${dashboard}`];
  if (installed) {
    lines.unshift(`Switchyard desktop ${installed.desktop}`);
    lines.push(`Bundled CLI ${installed.cli}`);
  }
  return lines.join("\n");
}

function Help({ about, installed, name }: { about: About; installed?: InstalledVersions; name?: string }) {
  const [copied, flash] = useSavedFlash(1500);
  const details = [versionDetails(about.version, installed), `Dokploy ${about.engine ?? "unknown"}`, `Docker ${about.docker ?? "unknown"}`, about.computer ?? "computer unknown"].join("\n");
  return (
    <Row
      title="Something doesn't work?"
      line={<>{name ? `Ask ${name} first: it can read the logs of your apps. ` : ""}There are <Out to={`${HOME}/tree/main/docs`}>guides</Out>, and you can <Out to={`${HOME}/issues`}>report a problem</Out>. The details help us then. They hold no names and no passwords.</>}
      action={<button type="button" onClick={() => void copyText(details).then(flash, () => {})} className={button.plain}><span aria-live="polite">{copied ? "Copied" : "Copy the details"}</span></button>}
    />
  );
}
