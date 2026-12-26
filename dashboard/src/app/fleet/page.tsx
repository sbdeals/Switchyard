import { FleetStudio } from "@/components/fleet-mesh/FleetStudio";
import { plannerPage } from "@/components/PlannerPage";
import { sampleFleet } from "@/lib/fleet-mesh";

export const dynamic = "force-dynamic";
export const metadata = { title: "Fleet mesh · Switchyard" };

export default async function Page() {
  return plannerPage("/fleet", (scope) => (
    <FleetStudio key={scope} scope={scope} initialPlan={sampleFleet()} />
  ));
}
