"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { MotionConfig } from "framer-motion";
import { reducedMotionQuery, reveal } from "@/lib/motion";

function subscribe(onChange: () => void) {
  const media = window.matchMedia(reducedMotionQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function reduceMotion() {
  return window.matchMedia(reducedMotionQuery).matches;
}

/** Framer's user setting handles transforms. Also skip fades and delays. */
export function MotionProvider({ children }: { children: ReactNode }) {
  const reduce = useSyncExternalStore(subscribe, reduceMotion, () => true);
  return (
    <MotionConfig reducedMotion="user" skipAnimations={reduce} transition={reduce ? { duration: 0 } : reveal}>
      {children}
    </MotionConfig>
  );
}
