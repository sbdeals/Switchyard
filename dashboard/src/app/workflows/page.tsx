import { PlatformPage } from "@/components/platform/PlatformPage";
import { WorkflowStudio } from "@/components/workflows/WorkflowStudio";

export const metadata = { title: "Workflow studio | Switchyard" };

export default function WorkflowsPage() {
  return (
    <PlatformPage path="/workflows">
      <WorkflowStudio />
    </PlatformPage>
  );
}
