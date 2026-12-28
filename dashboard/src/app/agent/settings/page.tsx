import type { Metadata } from "next";
import { OnlyBackups, SettingsPage } from "@/agent/components/settings/SettingsPage";
import { OwnerOnly } from "@/agent/lib/core/owner-only";

export const metadata: Metadata = { title: "Settings" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <OwnerOnly without={<OnlyBackups />}><SettingsPage /></OwnerOnly>;
}
