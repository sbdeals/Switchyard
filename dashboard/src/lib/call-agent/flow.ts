import type { BusinessHours, CallAgent, FlowNode, FlowNodeId } from "./types";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Compare wall time in the business's time zone, including both occurrences of
// a repeated DST hour. An overnight interval belongs to the day it starts.
export function isBusinessHours(hours: BusinessHours, now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: hours.timeZone, weekday: "short", hourCycle: "h23",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  const day = days.indexOf(part("weekday"));
  const time = `${part("hour")}:${part("minute")}`;
  if (hours.open > hours.close) {
    return (hours.days.includes(day) && time >= hours.open) ||
      (hours.days.includes((day + 6) % 7) && time < hours.close);
  }
  return hours.days.includes(day) && time >= hours.open && time < hours.close;
}

export function afterHoursNode(hours: BusinessHours): FlowNodeId {
  if (hours.afterHours === "transfer") return "escalate";
  if (hours.afterHours === "voicemail") return "voicemail";
  return "capture";
}

export function compileFlow(agent: CallAgent): FlowNode[] {
  const { hours, escalation, fields } = agent;
  const rules = [
    escalation.keywords.length ? `${escalation.keywords.length} keyword${escalation.keywords.length === 1 ? "" : "s"}` : "",
    escalation.frustration && "frustration",
    escalation.vip && "VIP",
  ].filter(Boolean);
  const after = afterHoursNode(hours);
  return [
    { id: "greeting", label: "Greeting", detail: agent.greeting, next: ["hours"] },
    {
      id: "hours", label: "Business hours",
      detail: `${hours.open}–${hours.close} · ${hours.afterHours} after hours`,
      next: after === "capture" ? ["capture"] : ["capture", after],
    },
    {
      id: "capture", label: "Capture details",
      detail: `${fields.length} field${fields.length === 1 ? "" : "s"} · ${fields.filter(field => field.required).length} required`,
      next: rules.length ? ["escalate", "complete"] : ["complete"],
    },
    {
      id: "escalate", label: "Escalation",
      detail: rules.join(" · ") || (after === "escalate" ? "After hours only" : "Off"),
      next: escalation.voicemailFallback ? ["voicemail", "complete"] : ["complete"],
    },
    {
      id: "voicemail", label: "Voicemail",
      detail: escalation.voicemailFallback ? "Transfer fallback on" : "Transfer fallback off",
      next: ["complete"],
    },
    { id: "complete", label: "Disposition", detail: "New ticket on the call board", next: [] },
  ];
}
