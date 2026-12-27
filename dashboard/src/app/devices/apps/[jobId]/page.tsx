import { notFound } from "next/navigation";
import { AppViewer } from "@/components/devices/AppViewer";

export const metadata = { title: "Device app | Switchyard", referrer: "no-referrer" };

export default async function Page({ params }: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(jobId)) notFound();
  return <AppViewer key={jobId} jobId={jobId} />;
}
