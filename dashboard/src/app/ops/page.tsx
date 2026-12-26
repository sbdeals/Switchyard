import { PlatformPage } from "@/components/platform/PlatformPage";
import { OpsCenter } from "@/components/ops-center/OpsCenter";

export const metadata = { title: "Service health | Switchyard" };

export default function Page() {
  return <PlatformPage path="/ops"><OpsCenter /></PlatformPage>;
}
