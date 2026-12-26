import { HOUR } from "./types";

const integers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export const count = (value: number) => integers.format(value);

export function duration(ms: number): string {
  if (!ms) return "0m";
  if (ms < 1_000) return ms < 1 ? "<1ms" : `${count(ms)}ms`;
  if (ms < 59_500) return `${Math.round(ms / 1000)}s`;
  if (ms >= 1_000 * HOUR) return `${count(ms / HOUR)}h`;
  const minutes = Math.round(ms / 60_000);
  const remainder = minutes % 60;
  return [minutes >= 60 && `${Math.floor(minutes / 60)}h`, remainder && `${remainder}m`].filter(Boolean).join(" ");
}

export function percent(n: number, total: number) {
  const pct = total ? Math.round(n * 1_000 / total) / 10 : 0;
  if (!pct && n > 0) return "<0.1%";
  if (pct === 100 && n < total) return ">99.9%";
  return `${pct}%`;
}
