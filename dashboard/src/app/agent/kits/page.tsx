import type { Metadata } from "next";
import { KitsPage } from "@/agent/components/kits/KitsPage";
import { OwnerOnly } from "@/agent/lib/core/owner-only";

export const metadata: Metadata = { title: "Kits" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <OwnerOnly><KitsPage /></OwnerOnly>;
}
