import { PlatformPage } from "@/components/platform/PlatformPage";
import { StackCatalog } from "@/components/vertical-stacks/StackCatalog";

export const metadata = { title: "Stack catalog | Switchyard" };

export default function StacksPage() {
  return (
    <PlatformPage path="/stacks">
      <StackCatalog />
    </PlatformPage>
  );
}
