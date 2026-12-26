import {
  afterHoursRoutes, dispositions, MAX_UTTERANCES, MAX_UTTERANCE_LENGTH, presetIds,
  type CallAgent, type Disposition, type SimulationInput,
} from "./types";

export class ValidationError extends Error {}

// Never include rejected payloads in client errors. These inputs can contain PII.
function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("Expected an object.");
  }
  return input as Record<string, unknown>;
}

function list(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new ValidationError(`${label} must contain ${min} to ${max} items.`);
  }
  return value;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length > max || !value.trim() || value.includes("\0")) {
    throw new ValidationError(`${label} must contain 1 to ${max} characters.`);
  }
  return value.trim();
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new ValidationError("Expected a true or false setting.");
  return value;
}

function choice<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const found = allowed.find(item => item === value);
  if (!found) throw new ValidationError(`Choose a valid ${label}.`);
  return found;
}

function time(value: unknown): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new ValidationError("Enter hours in 24-hour HH:mm format.");
  }
  return value;
}

function parseHours(value: unknown): CallAgent["hours"] {
  const hours = object(value);
  const timeZone = text(hours.timeZone, "Time zone", 80);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ValidationError("Choose a valid time zone.");
  }
  const days = list(hours.days, "Open days", 1, 7).map(day => {
    if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
      throw new ValidationError("Choose days from Sunday through Saturday.");
    }
    return day;
  });
  if (new Set(days).size !== days.length) throw new ValidationError("Select each day once.");
  const open = time(hours.open);
  const close = time(hours.close);
  if (open === close) throw new ValidationError("Opening and closing times must differ.");
  return { timeZone, days, open, close, afterHours: choice(hours.afterHours, afterHoursRoutes, "after-hours route") };
}

function parseFields(value: unknown): CallAgent["fields"] {
  const keys = new Set<string>();
  const labels = new Set<string>();
  return list(value, "Capture fields", 1, 16).map(item => {
    const field = object(item);
    const key = text(field.key, "Field key", 32);
    const label = text(field.label, "Field label", 60);
    if (!/^[a-z][a-zA-Z0-9_]*$/.test(key) || key in Object.prototype) {
      throw new ValidationError("Start field keys with a lowercase letter and use letters, digits or underscores.");
    }
    // Labels double as delimiters in the simulator's "Label: value" answers.
    if (/[:;\r\n]/.test(label)) {
      throw new ValidationError("Use field labels without colons, semicolons or line breaks.");
    }
    if (keys.has(key) || labels.has(label.toLowerCase())) {
      throw new ValidationError("Use a different key and label for each capture field.");
    }
    keys.add(key);
    labels.add(label.toLowerCase());
    return { key, label, required: flag(field.required) };
  });
}

function parseKeywords(value: unknown): string[] {
  return list(value, "Emergency phrases", 0, 24).map(item => {
    const phrase = text(item, "Emergency phrase", 60);
    if (!/[\p{L}\p{N}]/u.test(phrase.normalize("NFKC")) || /[,\r\n]/.test(phrase)) {
      throw new ValidationError("Use separate emergency phrases containing letters or numbers.");
    }
    return phrase;
  });
}

// Rebuild the allowlisted object at every level so unrecognized properties
// (e.g. caller-supplied provider URLs or secrets) cannot travel to the store.
export function parseAgent(value: unknown): CallAgent {
  const agent = object(value);
  const id = agent.id === undefined ? "" : agent.id;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{0,80}$/.test(id)) {
    throw new ValidationError("Invalid agent ID.");
  }
  const escalation = object(agent.escalation);
  return {
    id,
    preset: choice(agent.preset, presetIds, "preset"),
    name: text(agent.name, "Agent name", 80),
    greeting: text(agent.greeting, "Greeting", 500),
    persona: text(agent.persona, "Persona", 2000),
    hours: parseHours(agent.hours),
    escalation: {
      keywords: parseKeywords(escalation.keywords),
      frustration: flag(escalation.frustration),
      vip: flag(escalation.vip),
      voicemailFallback: flag(escalation.voicemailFallback),
    },
    fields: parseFields(agent.fields),
    localOnly: flag(agent.localOnly),
  };
}

export function parseSimulation(value: unknown): SimulationInput {
  const input = object(value);
  return {
    agent: parseAgent(input.agent),
    afterHours: flag(input.afterHours),
    utterances: list(input.utterances, "Caller messages", 0, MAX_UTTERANCES)
      .map(message => text(message, "Caller message", MAX_UTTERANCE_LENGTH)),
  };
}

export function parseDisposition(value: unknown): Disposition {
  return choice(value, dispositions, "disposition");
}
