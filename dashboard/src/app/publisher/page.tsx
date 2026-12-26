import { PlatformPage } from "@/components/platform/PlatformPage";
import { Publisher } from "@/components/site-publisher/Publisher";

export const metadata = { title: "Project sites | Switchyard" };

export default function Page() {
  return <PlatformPage path="/publisher" siteDirectory><Publisher /></PlatformPage>;
}
