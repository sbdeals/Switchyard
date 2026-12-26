import { generatePlaybook } from "@/lib/migrations/playbook";
import { plannerPost } from "@/lib/planner-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return plannerPost(request, ["profile"], "Check the migration profile and cutover settings.",
    ({ profile }) => generatePlaybook(profile));
}
