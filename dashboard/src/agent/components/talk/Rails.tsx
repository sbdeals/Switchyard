"use client";

import { useEffect, useRef } from "react";
import type { Presence } from "@/agent/lib/core/types";
import { useTheme } from "@/components/ThemeProvider";

const LINES = 7;
/** How far the lines swing, by what is going on. */
const SWING: Record<Presence, number> = {
  off: 1.5, starting: 5, ready: 2.5, thinking: 6, working: 5, waiting: 2.5, speaking: 20, listening: 15, problem: 1.5,
};
const COLORS = {
  dark: { from: "#a06bff", middle: "#4a9eff", to: "#2dd4bf", light: "200,170,255", hold: "245,166,35", rail: "#8f7bd9" },
  light: { from: "#7c3aed", middle: "#2563b8", to: "#0f766e", light: "124,58,237", hold: "179,107,0", rail: "#8a76c4" },
} as const;

/** The card of an app in the yard. The rails run to the element with this id. */
export const railId = (appId: string): string => `yard-${appId}`;

/**
 * Seven thin rails above the message box: the assistant itself. They lie still
 * when nothing happens, move when it thinks, and swing with the voice. While
 * it works on an app, a track runs from the conversation to that app.
 */
export function Rails({ presence, level, from, column, workingOn, waitingFor }: {
  presence: Presence;
  /** How loud it is right now, 0 to 1. */
  level?: () => number;
  /** The message box and the notes on it: the rails lie just above. */
  from: React.RefObject<HTMLElement | null>;
  /** The conversation: the rails are as wide as it is. */
  column: React.RefObject<HTMLElement | null>;
  workingOn: readonly string[];
  waitingFor: readonly string[];
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { theme } = useTheme();
  const now = useRef({ presence, level, workingOn, waitingFor });
  useEffect(() => { now.current = { presence, level, workingOn, waitingFor }; });

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const color = COLORS[theme];
    let frame = 0;
    let swing = SWING[now.current.presence];
    let last = 0;

    const fit = () => {
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const { width, height } = element.getBoundingClientRect();
      element.width = Math.round(width * scale);
      element.height = Math.round(height * scale);
      context.setTransform(scale, 0, 0, scale, 0, 0);
    };

    const track = (sx: number, sy: number, id: string, time: number, held: boolean, origin: DOMRect) => {
      const card = document.getElementById(railId(id));
      if (!card) return;
      const rect = card.getBoundingClientRect();
      if (rect.width === 0) return;
      const ex = rect.left - origin.left - 2;
      const ey = rect.top - origin.top + rect.height / 2;
      // Under the edge of the yard there is nothing to point at.
      if (ex < sx || ey < 0 || ey > origin.height) return;
      const c1 = sx + Math.min(90, (ex - sx) * 0.55);
      const c2 = ex - Math.min(70, (ex - sx) * 0.5);
      for (const offset of [-2.4, 2.4]) {
        context.beginPath();
        context.moveTo(sx, sy + offset);
        context.bezierCurveTo(c1, sy + offset, c2 + offset, ey + offset, ex, ey + offset);
        context.strokeStyle = held ? `rgba(${color.hold},.45)` : `${color.rail}66`;
        context.lineWidth = 1.2;
        context.stroke();
      }
      if (held || calm.matches) return;
      for (let i = 0; i < 16; i++) {
        const at = ((time * 0.00045) % 1) - i * 0.012;
        if (at < 0) continue;
        const rest = 1 - at;
        const x = rest ** 3 * sx + 3 * rest ** 2 * at * c1 + 3 * rest * at ** 2 * c2 + at ** 3 * ex;
        const y = rest ** 3 * sy + 3 * rest ** 2 * at * sy + 3 * rest * at ** 2 * ey + at ** 3 * ey;
        context.fillStyle = `rgba(${color.light},${0.9 * (1 - i / 16)})`;
        context.beginPath();
        context.arc(x, y, 3.4 * (1 - i / 20), 0, 7);
        context.fill();
      }
    };

    const draw = (time: number) => {
      frame = requestAnimationFrame(draw);
      const state = now.current;
      const lively = !["ready", "off", "problem", "waiting"].includes(state.presence) || state.workingOn.length > 0;
      // Nothing happens: a quarter of the frames is enough for a slow swell.
      if (time - last < (calm.matches ? 400 : lively ? 0 : 60)) return;
      last = time;
      const box = from.current?.getBoundingClientRect();
      const area = column.current?.getBoundingClientRect();
      if (!box || !area) return;
      const origin = element.getBoundingClientRect();
      context.clearRect(0, 0, origin.width, origin.height);
      // Who doesn't want things to move sees by the height of the swell what goes on.
      const loud = calm.matches ? 0.4 : state.level?.() ?? 0;
      const target = SWING[state.presence] * (state.presence === "speaking" || state.presence === "listening" ? 0.25 + loud * 1.1 : 1);
      // A voice begins suddenly and fades away.
      swing += (target - swing) * (target > swing ? 0.35 : 0.12);
      const left = area.left - origin.left;
      const right = area.right - origin.left;
      const middle = box.top - origin.top - 34;
      const clock = calm.matches ? 0 : time;
      context.globalCompositeOperation = theme === "dark" ? "lighter" : "source-over";
      const gradient = context.createLinearGradient(left, 0, right, 0);
      const off = state.presence === "off" || state.presence === "problem";
      gradient.addColorStop(0, `${color.from}00`);
      gradient.addColorStop(0.25, off ? "#8888a055" : `${color.from}66`);
      gradient.addColorStop(0.7, off ? "#8888a044" : `${color.middle}5c`);
      gradient.addColorStop(1, `${color.to}${state.workingOn.length + state.waitingFor.length > 0 ? "4a" : "00"}`);
      context.strokeStyle = gradient;
      context.lineWidth = 1.1;
      for (let i = 0; i < LINES; i++) {
        const lane = i - (LINES - 1) / 2;
        context.beginPath();
        for (let x = left; x <= right; x += 4) {
          const along = (x - left) / (right - left);
          const open = Math.sin(Math.PI * along) ** 1.5;
          const y = middle + lane * 3.4 * (1 + 0.7 * open)
            + open * swing * Math.sin(along * 9 + clock * 0.0022 * (1 + i * 0.07) + i * 0.55) * Math.cos(along * 3.1 - clock * 0.0011 + i * 0.3);
          if (x === left) context.moveTo(x, y);
          else context.lineTo(x, y);
        }
        context.stroke();
      }
      for (const id of state.workingOn) track(right - 2, middle, id, time, false, origin);
      for (const id of state.waitingFor) track(right - 2, middle, id, time, true, origin);
    };

    const resize = new ResizeObserver(fit);
    resize.observe(element);
    fit();
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
    };
  }, [theme, from, column]);

  return <canvas ref={canvas} aria-hidden="true" className="pointer-events-none absolute inset-0 z-[1] size-full" />;
}
