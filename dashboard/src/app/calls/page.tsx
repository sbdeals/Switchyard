import { unstable_rethrow } from "next/navigation";
import { ErrorPanel } from "@/components/ErrorPanel";
import { LogoutButton } from "@/components/LogoutButton";
import { Studio } from "@/components/call-agent/Studio";
import { callAgentAccess } from "@/lib/call-agent/access";
import { listAgents } from "@/lib/call-agent/store";

export const dynamic = "force-dynamic";
export const metadata = { title: "Call Agent Studio · Switchyard" };

async function loadStudio() {
  try {
    const access = await callAgentAccess();
    if (!access) return { error: "Ask a workspace owner for access to Call Agent Studio." };
    return { access, agents: await listAgents(access.scope) };
  } catch (error) {
    unstable_rethrow(error);
    return { error: "Could not load call agents. Check your workspace connection and storage, then reload this page." };
  }
}

export default async function CallsPage() {
  const { access, agents, error } = await loadStudio();
  if (!access) {
    return (
      <>
        <LogoutButton />
        <ErrorPanel message={error}>{null}</ErrorPanel>
      </>
    );
  }
  return (
    <main>
      <LogoutButton />
      <Studio key={access.scope} initialAgents={agents} canEdit={access.canEdit} orgId={access.scope} />
    </main>
  );
}
