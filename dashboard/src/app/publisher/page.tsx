import { PlatformPage } from "@/components/platform/PlatformPage";
import { Publisher } from "@/components/site-publisher/Publisher";

export const metadata = { title: "Website publisher | Switchyard" };

export default function Page() {
  return <PlatformPage path="/publisher"><Publisher /></PlatformPage>;
}
