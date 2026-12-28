import { Devices } from "@/components/devices/Devices";
import { PlatformPage } from "@/components/platform/PlatformPage";

export const metadata = { title: "Devices & AI | Switchyard" };

export default function Page() {
  return <PlatformPage path="/devices"><Devices /></PlatformPage>;
}
