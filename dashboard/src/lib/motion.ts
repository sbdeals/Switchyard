import type { Transition } from "framer-motion";

// Framer takes seconds. The canvas and the matching CSS tokens use milliseconds.
export const panelDurationMs = 240;
export const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
export const reveal = { duration: 0.18, ease: [0.2, 0.75, 0.25, 1] } as const satisfies Transition;
export const glide = { type: "spring", duration: 0.22, bounce: 0 } as const satisfies Transition;
