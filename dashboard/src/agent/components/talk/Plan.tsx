"use client";

import { motion, useReducedMotion } from "framer-motion";

const START = "M190 320";
const TRACKS = {
  apps: `${START}C245 320 235 133 290 133`,
  files: `${START}C245 320 235 243 290 243`,
  internet: `${START}H456`,
} as const;
/** The same commands in both, so that the track can move. */
const toBrain = (local: boolean) => `${START}C245 320 235 503 290 503L${local ? 290 : 532} 503`;

const GLYPHS = {
  assistant: "M4 14c4 0 4-7 9-7h3M4 14h12",
  apps: "M4 5h5v5H4zM11 5h5v5h-5zM4 12h5v5H4zM11 12h5v5h-5z",
  files: "M3 6h5l2 2h7v8H3z",
  internet: "M10 3a7 7 0 1 0 0 14a7 7 0 0 0 0-14M3 10h14M10 3c-4 4-4 10 0 14M10 3c4 4 4 10 0 14",
  brain: "M10 4a3 3 0 0 0-5 2a3 3 0 0 0-1 5a3 3 0 0 0 3 5a2 2 0 0 0 3-1zM10 4a3 3 0 0 1 5 2a3 3 0 0 1 1 5a3 3 0 0 1-3 5a2 2 0 0 1-3-1z",
} as const;

/**
 * A drawing of what is being set up, true at every moment: the assistant in
 * this computer, what it can reach, and what is closed. The brain stands
 * inside the fence or outside of it, depending on which one was chosen.
 */
export function Plan({ name, brain, apps, waking }: { name: string; brain: { label: string; local: boolean } | null; apps: number; waking: boolean }) {
  const calm = useReducedMotion() ?? false;
  const local = brain?.local ?? true;
  return (
    <svg viewBox="0 0 720 620" role="img" aria-label={words(name, brain, apps)} className="h-auto w-full max-w-[46rem] font-sans">
      <rect x="16" y="46" width="466" height="532" rx="26" fill="var(--color-bg-elevated)" fillOpacity=".5" stroke="var(--color-border-strong)" strokeWidth="1.6" strokeDasharray="7 7" />
      <rect x="42" y="34" width="124" height="24" fill="var(--color-yard)" />
      <text x="54" y="52" className="display" fontSize="18" fill="var(--color-fg-muted)">This computer</text>

      <Track d={TRACKS.apps} />
      <Track d={TRACKS.files} closed />
      <Track d={TRACKS.internet} closed />
      <BufferStop x={456} y={320} />
      <Track d="M500 320H532" closed />
      <Track d={toBrain(local)} faint={!brain} calm={calm} />
      {waking && !calm && [TRACKS.apps, toBrain(local)].map((d, i) => (
        <circle key={i} r="4.5" fill="var(--color-brand)">
          <animateMotion dur="1.6s" repeatCount="indefinite" begin={`${i * 0.8}s`} path={d} keyPoints={i ? "1;0" : "0;1"} keyTimes="0;1" />
        </circle>
      ))}

      <Lamp x={250} y={170} color="var(--color-warn-solid)" title="Asks you first" />
      <Lamp x={248} y={262} color="var(--color-idle)" title="Closed" />

      <Node x={40} y={284} width={150} glyph="assistant" title={name || "…"} line="its own computer" lit pulse={waking && !calm} />
      <Node x={290} y={97} width={172} glyph="apps" title="Your apps" line={apps ? `${apps} · asks before risks` : "asks before risks"} />
      <Node x={290} y={207} width={172} glyph="files" title="Your files" line="closed for now" quiet />
      <Node x={532} y={284} width={172} glyph="internet" title="The internet" line="closed for now" quiet />
      <motion.g initial={false} animate={{ x: local ? 290 : 532 }} transition={calm ? { duration: 0 } : { type: "spring", stiffness: 120, damping: 20 }}>
        <Node x={0} y={467} width={172} glyph="brain" title={brain ? brain.label.split(/ (?:on|from|in) /)[0] : "A brain"} line={!brain ? "you choose it next" : local ? "nothing leaves here" : "gets your questions"} quiet={!brain} lit={!!brain} />
      </motion.g>
    </svg>
  );
}

function words(name: string, brain: { label: string; local: boolean } | null, apps: number): string {
  return [
    `${name} gets a closed computer of its own inside this computer.`,
    `It can work on your ${apps || ""} apps, and asks before anything risky. Your files and the internet are closed until you open them.`,
    brain ? `It thinks with ${brain.label}${brain.local ? ", on this computer" : ", outside of this computer"}.` : "",
  ].join(" ").replace(/\s+/g, " ");
}

/** Two thin rails. */
function Track({ d, closed, faint, calm = true }: { d: string; closed?: boolean; faint?: boolean; calm?: boolean }) {
  const color = closed || faint ? "var(--color-border-control)" : "var(--color-brand)";
  return (
    <g fill="none" opacity={closed || faint ? 0.45 : 0.8}>
      <motion.path initial={false} animate={{ d }} transition={calm ? { duration: 0 } : { type: "spring", stiffness: 120, damping: 20 }} stroke={color} strokeWidth="6" />
      <motion.path initial={false} animate={{ d }} transition={calm ? { duration: 0 } : { type: "spring", stiffness: 120, damping: 20 }} stroke="var(--color-yard)" strokeWidth="3.4" />
    </g>
  );
}

/** Here a track ends. */
function BufferStop({ x, y }: { x: number; y: number }) {
  return <path d={`M${x} ${y - 11}v22M${x} ${y - 7}h-7M${x} ${y + 7}h-7`} stroke="var(--color-fg-subtle)" strokeWidth="3" strokeLinecap="round" fill="none" />;
}

function Lamp({ x, y, color, title }: { x: number; y: number; color: string; title: string }) {
  return (
    <g>
      <title>{title}</title>
      <circle cx={x} cy={y} r="10" fill={color} opacity=".22" />
      <circle cx={x} cy={y} r="5" fill={color} stroke="var(--color-yard)" strokeWidth="1.6" />
    </g>
  );
}

function Node({ x, y, width, glyph, title, line, lit, quiet, pulse }: {
  x: number; y: number; width: number; glyph: keyof typeof GLYPHS; title: string; line: string; lit?: boolean; quiet?: boolean; pulse?: boolean;
}) {
  const short = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
  return (
    <g transform={`translate(${x} ${y})`} opacity={quiet ? 0.72 : 1}>
      {pulse && <rect width={width} height="72" rx="18" fill="none" stroke="var(--color-brand)" strokeWidth="2"><animate attributeName="stroke-opacity" values=".9;.15;.9" dur="1.8s" repeatCount="indefinite" /></rect>}
      <rect width={width} height="72" rx="16" fill="var(--color-surface)" stroke={lit ? "var(--color-brand)" : "var(--color-border-strong)"} strokeWidth="1.4" />
      <g transform="translate(13 13)" fill="none" stroke={lit ? "var(--color-brand)" : "var(--color-fg-muted)"} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={GLYPHS[glyph]} /></g>
      <text x="42" y="30" fontSize="16.5" fontWeight="600" fill="var(--color-fg)">{short(title, Math.floor((width - 46) / 8.6))}</text>
      <text x="14" y="56" fontSize="14" fill="var(--color-fg-muted)">{short(line, Math.floor((width - 20) / 6.6))}</text>
    </g>
  );
}
