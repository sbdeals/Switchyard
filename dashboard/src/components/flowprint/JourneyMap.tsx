"use client";

import { memo, useId, useMemo, useState } from "react";
import { MousePointerClick } from "lucide-react";
import { layout, type Ribbon, type Station } from "@/lib/flowprint/layout";
import { count, duration } from "@/lib/flowprint/format";
import type { FlowStats, HandoffStats } from "@/lib/flowprint/types";
import styles from "./Flowprint.module.css";

const palette = [
  ["#b690ff", "#9677fc", "#d18bdc"],
  ["#9582ff", "#7887ff", "#b675ee"],
  ["#5da5ff", "#8a83ff", "#798fff"],
  ["#36c7d9", "#5fa9ff", "#56beea"],
  ["#42deaf", "#35bbdf", "#68daee"],
];

function color(node: Station) {
  return palette[Math.min(node.step, palette.length - 1)][node.rank % 3];
}

function curve(link: Ribbon, offset: number, reverse = false) {
  const { start, end, y1, y2 } = link;
  const dx = (end.x - start.x) * 0.48;
  const points = [
    [start.x, y1 + offset], [start.x + dx, y1 + offset],
    [end.x - dx, y2 + offset], [end.x, y2 + offset],
  ];
  if (reverse) points.reverse();
  return `${reverse ? "L" : "M"}${points[0]} C${points.slice(1).join(" ")}`;
}

interface MapProps {
  stats: FlowStats;
  selected: HandoffStats;
  onSelect: (handoff: HandoffStats) => void;
}

// Keep the SVG stable while the percentage slider updates the projection.
export const JourneyMap = memo(function JourneyMap({ stats, selected, onSelect }: MapProps) {
  const id = useId();
  const { journeys, handoffs } = stats;
  const { width, height, stations, ribbons } = useMemo(() => layout(journeys, selected), [journeys, selected]);
  const pairs = useMemo(() => new Map(handoffs.map((pair) => [JSON.stringify([pair.from, pair.to]), pair])), [handoffs]);
  const [hover, setHover] = useState<Ribbon | null>(null);
  const pairOf = (link: Ribbon) => link.start.grouped || link.end.grouped
    ? undefined : pairs.get(JSON.stringify([link.start.label, link.end.label]));
  const preview = hover && ribbons.includes(hover) ? pairOf(hover) : undefined;
  const highlighted = new Set(ribbons.filter((link) => pairOf(link) === selected).map((link) => link.start));
  const folded = stations.some((node) => node.grouped);

  return (
    <>
      <div className={styles.plot} role="region" aria-label="Journey map, scroll to see more steps" tabIndex={0}>
        <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ minWidth: width * 0.85 }}
          role="group" aria-label="Ribbons show how many cases passed between consecutive events">
          <defs>
            {ribbons.map((link, i) => {
              const active = pairOf(link) === selected;
              return (
                <linearGradient gradientUnits="userSpaceOnUse" x1={link.start.x} x2={link.end.x} id={`${id}-link-${i}`} key={i}>
                  <stop stopColor={active ? "#ffae45" : color(link.start)} />
                  <stop offset="1" stopColor={active ? "#ff795e" : color(link.end)} />
                </linearGradient>
              );
            })}
          </defs>
          {ribbons.map((link, i) => {
            const pair = pairOf(link);
            const active = pair === selected;
            const label = `${link.start.label} → ${link.end.label}, ${count(link.count)} at step ${link.start.step + 1}`;
            const gradient = `url(#${id}-link-${i})`;
            const middle = curve(link, link.thickness / 2);
            const body = `${curve(link, 0)} ${curve(link, link.thickness, true)} Z`;
            const lines = Math.min(11, Math.floor(link.thickness / 5));
            return (
              <g key={i} className={styles.ribbon} data-active={active}
                {...(pair ? {
                  role: "button", tabIndex: ribbons.length > 24 ? -1 : 0, "aria-label": label, "aria-pressed": active,
                  onMouseEnter: () => setHover(link), onMouseLeave: () => setHover(null),
                  onFocus: () => setHover(link), onBlur: () => setHover(null),
                  onClick: () => onSelect(pair),
                  onKeyDown: (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(pair);
                    }
                  },
                } : {})}>
                <title>{label}</title>
                <path className={styles.band} d={body} fill={gradient} stroke={gradient} />
                {Array.from({ length: lines }, (_, n) => (
                  <path key={n} d={curve(link, link.thickness * (n + 1) / (lines + 1))}
                    fill="none" stroke={gradient} strokeWidth="0.7" opacity={active ? 0.75 : 0.5} />
                ))}
                {active && <path className={styles.dashes} d={middle} fill="none" stroke="#ffdfae" strokeWidth="1.6" strokeDasharray="4 5" />}
                {pair && link.thickness < 14 && <path d={middle} fill="none" stroke="transparent" strokeWidth="14" />}
              </g>
            );
          })}
          {stations.map((node, i) => {
            const full = node.label;
            const chars = Array.from(full);
            const max = /[^ -~]/.test(full) ? 9 : /[MW]{4}/.test(full) ? 10 : 14;
            const short = chars.length > max ? chars.slice(0, max - 1).join("") + "…" : full;
            const tint = highlighted.has(node) ? "#ffb458" : color(node);
            return (
              <g key={i} transform={`translate(${node.x} ${node.y})`} textAnchor="middle">
                <title>{`${full} · ${count(node.count)}`}</title>
                <rect x="-5" width="10" height={Math.max(3, node.height)} rx="4" fill={tint}
                  stroke="var(--color-bg-elevated)" strokeWidth="1.5" />
                <text y="-26" className={styles.station}>{short}</text>
                <text y="-10" className={styles.volume}>{count(node.count)}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 py-2 text-xs text-fg-muted">
        <span className="flex min-w-0 items-center gap-2 [overflow-wrap:anywhere]">
          <MousePointerClick size={15} className="shrink-0 text-violet" aria-hidden="true" />
          {preview
            ? `${preview.from} → ${preview.to} · ${count(preview.cases)} ${preview.cases === 1 ? "case" : "cases"} · ${duration(preview.median)} median`
            : folded ? "Rare stages grouped. Use the handoff list to reveal them." : "Select a ribbon to test a faster handoff."}
        </span>
        <span className="min-[1230px]:hidden">Scroll for more steps →</span>
        <span className="flex items-center gap-2"><span className={styles.key} /> Selected handoff</span>
      </div>
    </>
  );
});
