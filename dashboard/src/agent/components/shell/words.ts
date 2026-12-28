import type { Incident, Presence, Step } from "@/agent/lib/core/types";

/** Once the app runs again, that is the news. */
export const aboutProblem = ({ kind, title, detail, target, mended }: Incident): { title: string; detail: string } => (mended && target
  ? { title: `“${target.name}” ${kind === "page" ? "opens" : "runs"} again`, detail: "If it stays like that for a while, this goes away. If it doesn't, you hear about it here." }
  : { title, detail });

/** "14 s", "2 min 5 s", "1 h 30 min" */
export function duration(ms: number): string {
  if (ms < 950) return "< 1 s";
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const both = (much: string, rest: number, unit: string) => (rest ? `${much} ${rest} ${unit}` : much);
  if (minutes >= 60) return both(`${Math.floor(minutes / 60)} h`, minutes % 60, "min");
  if (minutes >= 10) return `${minutes} min`;
  return minutes ? both(`${minutes} min`, seconds % 60, "s") : `${seconds} s`;
}

function amount(value: number, step: number): string {
  if (value < 1000) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value;
  let unit = -1;
  do { size /= step; unit++; } while (size >= 999.5 && unit < units.length - 1);
  return `${size >= 10 ? Math.round(size) : Number(size.toFixed(1))} ${units[unit]}`;
}

export const bytes = (value: number): string => amount(value, 1000);
/** Memory is counted in steps of 1024, unlike disks and downloads. */
export const memorySize = (value: number): string => amount(value, 1024);

/** "just now", "5 min ago", "yesterday", "12 Dec" */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  const day = (time: number) => { const date = new Date(time); return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); };
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 0) return `${Math.round(seconds / 3600)} h ago`;
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

export function presenceText(presence: Presence, note: string): string {
  if (note) return note;
  switch (presence) {
    case "off": return "asleep";
    case "starting": return "waking up…";
    case "ready": return "ready";
    case "thinking": return "thinking…";
    case "working": return "working…";
    case "waiting": return "waiting for your OK";
    case "speaking": return "speaking";
    case "listening": return "listening…";
    case "problem": return "something is wrong";
  }
}

export function greeting(hour: number): string {
  // "Good night" is a goodbye.
  if (hour < 5) return "Hello.";
  if (hour < 12) return "Good morning.";
  if (hour < 18) return "Good afternoon.";
  return "Good evening.";
}

/** Which apps the rails run to: those a running step is about. */
export function appsInWork(steps: readonly Step[]): string[] {
  return [...new Set(steps.filter((step) => step.state === "running" && step.target).map((step) => step.target!.id))];
}

/** "18:00" the way it is written here: "6:00 PM" */
export function clock(time: string, locale?: string): string {
  const [hour, minute] = time.split(":").map(Number);
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(locale, { timeStyle: "short" });
}

/** "today at 6:00 PM", on the clock of that place. */
export function nextTimeText(at: number, now: number, timeZone: string, locale?: string): string {
  const time = new Date(at).toLocaleTimeString(locale, { timeStyle: "short", timeZone });
  const day = (instant: number) => new Date(instant).toLocaleDateString("en-CA", { timeZone });
  if (day(at) === day(now)) return `today at ${time}`;
  if (day(at) === new Date(Date.parse(`${day(now)}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) return `tomorrow at ${time}`;
  return `${new Date(at).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "short", timeZone })} at ${time}`;
}
