"use client";

import { useEffect } from "react";
import { densityStore, viewPath } from "@/lib/platform/density";

// Desktop checks for an authenticated 200 here. Resolve the device's choice
// after hydration and replace this entry so Back never loops through home.
export function StartView() {
  useEffect(() => {
    window.location.replace(viewPath(densityStore().readView()));
  }, []);

  return <main role="status" className="grid min-h-dvh place-items-center text-sm text-fg-muted">Opening Switchyard…</main>;
}
