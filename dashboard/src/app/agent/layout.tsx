import type { Metadata } from "next";
import { unstable_rethrow } from "next/navigation";
import { appsPort } from "@/agent/lib/app-url";
import { currentAssistant } from "@/agent/lib/assistant/current";
import type { AssistantInfo } from "@/agent/lib/assistant/types";
import { notesTrouble } from "@/agent/lib/core/db";
import { isOwner, lastKnownAfter } from "@/agent/lib/core/owner";
import { getSettings } from "@/agent/lib/core/settings";
import { currentAccount } from "@/agent/lib/dokploy";
import { NotesTrouble } from "@/agent/components/NotesTrouble";
import { Shell, type Person } from "@/agent/components/shell/Shell";
import { TellClock } from "@/agent/components/shell/TellClock";
import "@fontsource-variable/bricolage-grotesque/standard.css";
import "./agent.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "Switchyard", template: "%s · Switchyard" },
  description: "An assistant that runs your apps on your own computer. It puts things online, looks after them, and asks before anything risky.",
};

function AgentView({ children }: { children: React.ReactNode }) {
  return (
    <div id="agent-view" className="agent-theme" data-apps-port={appsPort() || undefined}>
      {children}
    </div>
  );
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Without them all of this would look brand-new, or not work.
  const trouble = notesTrouble();
  if (trouble) return <AgentView><NotesTrouble trouble={trouble} /></AgentView>;
  let person: Person | null = null;
  let assistant: AssistantInfo | null = null;
  let clockless = false;
  try {
    const account = await currentAccount();
    person = { email: account.email, owner: isOwner(account) };
    if (person.owner) {
      assistant = await currentAssistant();
      clockless = !getSettings("assistant").timezone;
    }
  } catch (error) {
    // An expired session goes to the login page. If the engine underneath is
    // down, the frame still shows, and the page says what is wrong. An owner
    // also finds the way to the copies.
    unstable_rethrow(error);
    const known = await lastKnownAfter(error);
    if (known) person = { email: known.email, owner: true };
  }
  return (
    <AgentView>
      <Shell person={person} assistant={assistant}>{clockless && <TellClock />}{children}</Shell>
    </AgentView>
  );
}
