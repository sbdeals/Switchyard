"use client";

import { motion, useReducedMotion } from "framer-motion";
import { Mark } from "@/agent/components/shell/Mark";

/** Two rails from the assistant to Switchyard. Until it comes, the points between them lead nowhere. */
export function WayIn({ name, state }: { name: string; state: "waiting" | "open" | "closed" }) {
  const calm = useReducedMotion() ?? false;
  const open = state === "open";
  const near = open ? "var(--color-brand)" : "var(--color-border-control)";
  const rails = open ? "M42 28H233C250 28 270 28 287 28" : "M42 28H233C250 28 262 22 276 9";
  return (
    <svg viewBox="0 0 520 56" aria-hidden="true" className="h-auto w-full">
      {/* First both outsides, then both insides, or a hairline shows where the two pieces meet. */}
      {[["6", near, "var(--color-brand)"], ["3.4", "var(--color-surface)", "var(--color-surface)"]].map(([width, its, ours]) => (
        <g key={width} strokeWidth={width} fill="none" className="[&>path]:transition-[stroke] [&>path]:duration-500">
          <path d="M284 28H474" stroke={ours} />
          <motion.path initial={false} animate={{ d: rails }} transition={calm ? { duration: 0 } : { type: "spring", stiffness: 170, damping: 13 }} stroke={its} />
        </g>
      ))}
      {open && !calm && (
        <motion.circle cy="28" r="5" fill="var(--color-brand)" initial={{ cx: 42, opacity: 0 }} animate={{ cx: 474, opacity: [0, 1, 1, 0] }} transition={{ duration: 1.1, delay: 0.35, ease: "easeInOut" }} />
      )}
      {state === "waiting" && !calm && (
        <circle cx="42" cy="28" r="4" fill="var(--color-border-control)">
          <animate attributeName="cx" values="42;228" dur="2.6s" repeatCount="indefinite" />
          <animate attributeName="opacity" values="0;1;1;0" dur="2.6s" repeatCount="indefinite" />
        </circle>
      )}
      <circle cx="24" cy="28" r="17" fill={open ? "var(--color-brand-strong)" : "var(--color-surface)"} stroke={near} strokeWidth="1.6" strokeDasharray={open ? undefined : "4 4"} className="transition-[fill,stroke] duration-500" />
      <text x="24" y="33.5" textAnchor="middle" fontSize="15.5" fontWeight="600" fill={open ? "white" : "var(--color-fg-muted)"}>{[...name][0]?.toUpperCase()}</text>
      <rect x="474" y="8" width="40" height="40" rx="12" fill="var(--color-surface)" stroke="var(--color-brand)" strokeWidth="1.6" />
      <svg x="482" y="16" width="24" height="24"><Mark /></svg>
    </svg>
  );
}
