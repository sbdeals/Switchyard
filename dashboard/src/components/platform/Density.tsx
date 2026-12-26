"use client";

import { useSyncExternalStore } from "react";
import { motion } from "framer-motion";
import { densityStore, type Density } from "@/lib/platform/density";
import { glide } from "@/lib/motion";

const store = densityStore();
const serverDensity = (): Density => "simple";

export function useDensity() {
  const mode = useSyncExternalStore(store.subscribe, store.read, serverDensity);
  return { mode, setMode: store.write };
}

export function DensitySwitch() {
  const { mode, setMode } = useDensity();
  return (
    <div role="group" aria-label="Workspace density" className="isolate inline-flex rounded-lg border border-border-strong bg-bg-elevated p-0.5">
      {(["simple", "pro"] as const).map((value) => (
        <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}
          title={value === "simple" ? "Keep the essentials in view" : "Show technical controls and details"}
          className="relative min-h-8 rounded-md px-3 text-xs font-medium text-fg-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-violet aria-pressed:text-fg max-lg:min-h-10">
          {mode === value && <motion.span aria-hidden layoutId="density-indicator" transition={glide}
            className="absolute inset-0 -z-10 rounded-md bg-surface-hover shadow-sm" />}
          {value === "simple" ? "Simple" : "Pro"}
        </button>
      ))}
    </div>
  );
}
