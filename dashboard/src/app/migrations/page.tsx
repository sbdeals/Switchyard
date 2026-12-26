import { MigrationStudio } from "@/components/migrations/MigrationStudio";
import { plannerPage } from "@/components/PlannerPage";

export const dynamic = "force-dynamic";
export const metadata = { title: "Guided migrations · Switchyard" };

export default async function Page() {
  return plannerPage("/migrations", (scope) => <MigrationStudio key={scope} />);
}
