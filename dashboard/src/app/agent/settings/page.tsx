import type { Metadata } from "next";
import { OnlyBackups, SettingsPage } from "@/agent/components/settings/SettingsPage";
import { ViewSection } from "@/agent/components/settings/ViewSection";
import { Page as SettingsFrame } from "@/agent/components/shell/Page";
import { OwnerOnly } from "@/agent/lib/core/owner-only";

export const metadata: Metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

export default function Page() {
  const preferences = (
    <SettingsFrame title="Settings" line="Choose how Switchyard opens.">
      <div id="view"><ViewSection /></div>
    </SettingsFrame>
  );
  return <OwnerOnly member={preferences} without={<OnlyBackups />}><SettingsPage /></OwnerOnly>;
}
