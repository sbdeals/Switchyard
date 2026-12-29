import type { Metadata } from "next";
import { BrainPage } from "@/agent/components/brain/BrainPage";
import { OwnerOnly } from "@/agent/lib/core/owner-only";

export const metadata: Metadata = { title: "Brain" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <OwnerOnly><BrainPage /></OwnerOnly>;
}
