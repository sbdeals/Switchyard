import { afterHoursNode } from "./flow";
import { rememberCapture } from "./redact";
import type { CallAgent, CaptureField, SimulationInput, SimulationResult } from "./types";

type Escalation = SimulationResult["escalation"];

function words(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// A later, lower priority request must never clear a previous urgent alert.
// Match configured phrases as whole words, never as caller-supplied regexes.
function escalate(rules: CallAgent["escalation"], text: string, previous: Escalation): Escalation {
  const message = ` ${words(text)} `;
  if (previous === "emergency" || rules.keywords.some(keyword => {
    const phrase = words(keyword);
    return phrase && message.includes(` ${phrase} `);
  })) return "emergency";
  if (previous === "frustration" || (rules.frustration &&
    /\b(frustrated|furious|angry|upset|ridiculous|unacceptable|manager|supervisor|third time|real person)\b/.test(message))) {
    return "frustration";
  }
  if (previous === "vip" || (rules.vip && /\b(vip|v i p|priority customer)\b/.test(message))) return "vip";
  return previous;
}

const services = /\b(water heater|burst pipe|gas leak|no heat|leak(?:ing)?|drain|faucet|toilet|plumbing|hvac|air conditioning|furnace|boiler|heating|dental cleaning|checkup|appointment|reservation|catering|bookkeeping|payroll|audit notice|tax return|consultation)\b/i;
const namePattern = /^[\p{L}][\p{L}’'-]*(?: +[\p{L}][\p{L}’'-]*){0,3}$/u;
const nonNamePrefix = /^(?:i|we|can|please|my|no|yes|call|callback|phone|mobile|number|reach)\b/i;
const callbackPattern = /(?<![\d+])(?:(?:\+?1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4}|\+[1-9](?:[ .-]?\d){6,14})(?!\d)/;
const privateDate = /\b(?:dob|date of birth|birth\s*date|birthday|born)\b/i;

function plainName(text: string) {
  return namePattern.test(text) && !nonNamePrefix.test(text);
}

function callerNames(text: string) {
  const names: string[] = [];
  for (const intro of text.matchAll(/\b(?:my name is|this is|i am|i['’]m|name:|call me)\s+/gi)) {
    const name = text.slice(intro.index + intro[0].length)
      .split(/[,.;!?\d]|\s+(?:and|calling|from|at|please|call|my|on|with|i|actually|sorry)\b/i, 1)[0].trim();
    if (!namePattern.test(name) || /^(?:a|an|the|at|back|calling|here|frustrated|angry|upset|vip|urgent|emergency)\b/i.test(name)) continue;
    // Transcribers sometimes return lowercase names. Avoid treating ordinary
    // requests such as "I'm looking for help" as a caller's identity.
    if (/^i/i.test(intro[0]) && !/^\p{Lu}/u.test(name) &&
        (!name.includes(" ") || /^(?:\w+ing|in|out|not|really|unable|still|very)\b/i.test(name))) continue;
    names.push(name);
  }
  return names;
}

function capture(fields: Record<string, string>, field: CaptureField, value: string) {
  // Keep earlier sensitive answers available to the redactor after corrections.
  rememberCapture(fields, field, value);
  fields[field.key] = value;
}

function extract(
  schema: CaptureField[], fields: Record<string, string>, text: string,
  pending: CaptureField | undefined, escalation: Escalation,
) {
  text = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  const number = text.match(callbackPattern);
  const beforeNumber = number && text.slice(0, number.index).replace(/[\s,.;]+$/, "");
  const nameWithNumber = pending?.key === "name" && beforeNumber && plainName(beforeNumber)
    ? beforeNumber : undefined;
  const names = callerNames(text);
  const addresses = Array.from(text.matchAll(/\b\d{1,6} +[\p{L}][\p{L} .'-]*?\b(?:avenue|ave|road|rd|street|st|drive|dr|way|lane|ln|court|ct|place|pl|boulevard|blvd)\b(?:\.?,?\s+(?:apt\.?|suite|unit|#)\s*[\w-]+)?/giu),
    match => match[0]);
  if (!addresses.length) {
    const address = text.match(/\baddress is (.+)/i)?.[1];
    if (address) addresses.push(address);
  }
  const detected: Record<string, string | undefined> = {
    name: names.at(-1) ?? nameWithNumber,
    callback: number?.[0],
    address: addresses.at(-1),
    jobType: text.match(services)?.[0].toLowerCase(),
    urgency: /\b(routine|no rush|not urgent)\b/i.test(text) ? "routine"
      : /\b(urgent|asap|immediately|right now)\b/i.test(text) ? "urgent" : undefined,
    partySize: text.match(/\b(?:for |party of )([1-9]\d{0,2})\b(?!\s*(?:[:/]|[ap]\.?m\b|[.-]?\d))/i)?.[1],
    date: privateDate.test(text) ? undefined
      : text.match(/\b(?:today|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{4}-\d\d-\d\d)\b/i)?.[0],
  };
  // Retain only the last correction in the ticket. Every mention still
  // needs masking, even when that field is absent from the capture schema.
  for (const [key, values] of Object.entries({ name: names, address: addresses })) {
    for (const value of values) {
      rememberCapture(fields, { key, label: key, required: false }, value);
    }
  }
  // Explicit "Label: value" entries also work for arbitrary custom fields.
  for (const part of text.split(";")) {
    const split = part.indexOf(":");
    if (split < 0) continue;
    const label = part.slice(0, split).trim().toLowerCase();
    const value = part.slice(split + 1).trim();
    const field = schema.find(item => item.label.trim().toLowerCase() === label);
    if (!field || !value) continue;
    const previous = detected[field.key];
    if (previous && value !== previous) rememberCapture(fields, field, previous);
    if (field.key === "callback") {
      detected.callback = value.match(callbackPattern)?.[0];
      if (!detected.callback) rememberCapture(fields, field, value);
    } else if (field.key === "partySize") detected.partySize = value.match(/^[1-9]\d{0,2}$/)?.[0];
    else detected[field.key] = value;
  }
  if (escalation === "emergency") detected.urgency = "urgent";

  let captured = false;
  for (const field of schema) {
    const value = detected[field.key];
    if (Object.hasOwn(detected, field.key) && value) {
      capture(fields, field, value);
      captured = true;
    }
  }
  if (captured || escalation) return;
  // Treat a plain reply as the answer to the last question. Keep asking if
  // the caller gave an invalid number or answered with an unrelated sentence.
  if (pending && pending.key !== "callback" &&
      (pending.key !== "name" || plainName(text)) &&
      (pending.key !== "date" || !privateDate.test(text)) &&
      (pending.key !== "partySize" || /^[1-9]\d{0,2}$/.test(text))) {
    capture(fields, pending, text);
  } else {
    const notes = schema.find(field => field.key === "notes");
    if (notes) capture(fields, notes, text);
  }
}

function reply(result: SimulationResult, agent: CallAgent, pending?: CaptureField): string {
  if (result.escalation) {
    const reason = {
      emergency: "I’ve marked this urgent.",
      frustration: "I’m sorry this has been frustrating.",
      vip: "I’ve flagged your priority request.",
      "after-hours": "We’re currently closed.",
    }[result.escalation];
    const fallback = agent.escalation.voicemailFallback ? " If no one answers, please leave a voicemail." : "";
    return `${reason} I’ll request a transfer to the team.${fallback}`;
  }
  if (result.missed) return "Thank you. I’ve added your message to the voicemail queue.";
  if (!pending) return result.afterHours
    ? "Thanks. I’ve recorded a callback request for the next business day."
    : "Thank you. I have the details the team needs to follow up.";
  switch (pending.key) {
    case "name": return "May I have your name?";
    case "callback": return "What’s the best number to call you back on?";
    case "address": return "What’s the service address?";
    case "jobType": return "What would you like the team to help with?";
    default: return `Could you share the ${pending.label.toLowerCase()}?`;
  }
}

/**
 * Replay only caller messages against the current draft. The API uses the same
 * runner to derive the ticket, never trusting a client transcript or status.
 * The preview is ephemeral and intentionally unmasked until the display or
 * persistence boundary calls redactCall.
 */
export function simulate({ agent, utterances, afterHours }: SimulationInput, callerId?: string): SimulationResult {
  const start = afterHours ? afterHoursNode(agent.hours) : "greeting";
  const result: SimulationResult = {
    transcript: [], fields: {}, afterHours, activeNode: start,
    escalation: start === "escalate" ? "after-hours" : null,
    missed: start === "voicemail",
  };
  const notice = !afterHours ? "" : start === "escalate" ? reply(result, agent)
    : start === "voicemail" ? "We’re closed. Please leave a voicemail."
      : "We’re closed. Please leave your details for a callback.";
  result.transcript.push({ role: "agent", text: [agent.greeting, notice].filter(Boolean).join(" ") });

  // Only a verified provider can supply caller ID. A spoken callback number
  // takes precedence, and anonymous callers still get the normal question.
  const callback = agent.fields.find(field => field.key === "callback");
  if (callback && callerId && /^\+[1-9]\d{6,14}$/.test(callerId)) capture(result.fields, callback, callerId);

  const nextField = () => agent.fields.find(field => field.required && !result.fields[field.key]);
  for (const text of utterances) {
    result.transcript.push({ role: "caller", text });
    result.escalation = escalate(agent.escalation, text, result.escalation);
    extract(agent.fields, result.fields, text, nextField(), result.escalation);
    const pending = nextField();
    if (result.escalation) result.missed = false;
    result.activeNode = result.escalation ? "escalate"
      : result.missed ? "voicemail" : pending ? "capture" : "complete";
    result.transcript.push({ role: "agent", text: reply(result, agent, pending) });
  }
  return result;
}
