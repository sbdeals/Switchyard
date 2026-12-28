import { writeDownChange } from "@/agent/lib/core/dokploy-log";
import { answer, bodyOf, forOwner, Refusal } from "@/agent/lib/core/route";
import { noteWhatIsDeployed } from "@/agent/lib/dokploy";
import { keeper } from "@/agent/lib/walls/keeper";
import { readSaved } from "@/agent/lib/walls/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `switchyard deploy` starts an app in Dokploy by itself. Before that it asks here, and what
 * happens before every start from the dashboard happens: the app gets its place, and what is saved counts as online.
 */
export const POST = (request: Request) => forOwner(request, async ({ email }) => {
  const { application } = await bodyOf(request);
  if (typeof application !== "string" || !application) throw new Refusal("Say which app.");
  await keeper("application.dropDeployment", { applicationId: application }, () => noteWhatIsDeployed("application", application));
  // Without this, the deployment that comes next would look like somebody else's.
  const { name } = await readSaved("application", application);
  writeDownChange({ path: "application.dropDeployment", body: { applicationId: application, name }, email, ms: 0 });
  return answer({ ready: true });
});
