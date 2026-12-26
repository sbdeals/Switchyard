import { unstable_rethrow } from "next/navigation";
import type { Metadata } from "next";
import { listLocalPostgres } from "@/lib/dokploy";
import { Flowprint } from "@/components/flowprint/Flowprint";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Flowprint · Switchyard" };

export default async function FlowprintPage({
  searchParams,
}: {
  searchParams: Promise<{ database?: string | string[] }>;
}) {
  const { database } = await searchParams;
  let databases;
  try {
    databases = await listLocalPostgres();
  } catch (error) {
    unstable_rethrow(error);
    // Upstream messages can contain private data. Keep browser tools available.
    return <Flowprint databases={[]} discoveryFailed />;
  }
  return (
    <Flowprint
      databases={databases}
      initialDatabase={databases.find(({ id }) => id === database)?.id}
    />
  );
}
