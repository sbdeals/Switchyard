"use client";

import { KIT_IDS } from "@/agent/lib/kits/catalogue";
import type { KitsView } from "@/agent/lib/kits/types";
import { useJobs } from "@/agent/components/shell/jobs";
import { Page } from "@/agent/components/shell/Page";
import { Problem } from "@/agent/components/shell/panel-ui";
import { useLoad } from "@/agent/components/shell/use-load";
import { Kit } from "./Kit";

export function KitsPage() {
  const { data, problem, load } = useLoad<KitsView>("/api/agent/kits", {
    every: 20_000,
    again: (event) => event.type === "apps" || (event.type === "settings" && event.area === "kits") || (event.type === "job" && event.job.kind === "kit" && event.job.state !== "running"),
  });
  const jobs = useJobs("kit");
  return (
    <Page title="Kits" line="Everything for one purpose, set up together, and your assistant knows how to use it.">
      <Problem text={problem} />
      {(data || !problem) && KIT_IDS.map((id) => (
        <Kit key={id} id={id} kit={data?.kits.find((kit) => kit.id === id) ?? null} at={data?.at ?? 0} job={jobs.find(({ subject }) => subject === id)} reload={load} />
      ))}
    </Page>
  );
}
