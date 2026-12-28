import type { Metadata } from "next";
import { ActivityPage } from "@/agent/components/activity/ActivityPage";
import { OwnerOnly } from "@/agent/lib/core/owner-only";

export const metadata: Metadata = { title: "Activity" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <OwnerOnly><ActivityPage /></OwnerOnly>;
}
