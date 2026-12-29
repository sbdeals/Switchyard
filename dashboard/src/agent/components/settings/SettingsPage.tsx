"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Page } from "@/agent/components/shell/Page";
import { button } from "@/agent/components/shell/panel-ui";
import { useAgain } from "@/agent/components/shell/use-load";
import { AboutSection } from "./AboutSection";
import { AssistantSection } from "./AssistantSection";
import { AssistantsSection } from "./AssistantsSection";
import { BackupSection } from "./BackupSection";
import { ComputerSection } from "./ComputerSection";
import { MessagesSection } from "./MessagesSection";
import { SignInSection } from "./SignInSection";
import { ViewSection } from "./ViewSection";
import { VoiceSection } from "./VoiceSection";
import { WallsSection } from "./WallsSection";

/** Each part brings its own section, with its own loading and its own problems. The ids are used in links (/agent/settings#backups). */
const SECTIONS = [
  { id: "assistant", Section: AssistantSection },
  { id: "voice", Section: VoiceSection },
  { id: "computer", Section: ComputerSection },
  { id: "messages", Section: MessagesSection },
  { id: "others", Section: AssistantsSection },
  { id: "walls", Section: WallsSection },
  { id: "backups", Section: BackupSection },
  { id: "sign-in", Section: SignInSection },
  { id: "about", Section: AboutSection },
] as const;

/** The part that the address names stays in view while those above it arrive one after the other, until somebody looks elsewhere. */
function useNamedPart() {
  useEffect(() => {
    const part = document.getElementById(window.location.hash.slice(1));
    if (!part) return;
    const stay = new ResizeObserver(() => part.scrollIntoView());
    stay.observe(document.body);
    const over = new AbortController();
    over.signal.addEventListener("abort", () => stay.disconnect());
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(type, () => over.abort(), { passive: true, signal: over.signal });
    const timer = window.setTimeout(() => over.abort(), 15_000);
    return () => { window.clearTimeout(timer); over.abort(); };
  }, []);
}

export function SettingsPage() {
  useNamedPart();
  return (
    <Page title="Settings" line="Manage your assistant, voice, access and backups."
      action={<a href="#about" className={button.plain}>Views &amp; updates</a>}>
      {SECTIONS.map(({ id, Section }) => <div key={id} id={id} className="scroll-mt-8 empty:hidden"><Section /></div>)}
    </Page>
  );
}

/** While Dokploy doesn't answer. If that doesn't end by itself, putting everything back is what helps. */
export function OnlyBackups() {
  const router = useRouter();
  useAgain(true, () => router.refresh());
  return (
    <Page title="Settings" line="Dokploy isn't responding. You can still change your view and access your backups.">
      <div id="view"><ViewSection /></div>
      <div id="backups" className="scroll-mt-8"><BackupSection /></div>
    </Page>
  );
}
