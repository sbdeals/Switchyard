import { validateCron } from "@/lib/platform/cron";
import { redactErrorMessage } from "@/lib/error-redaction";
import { assertPublicUrl } from "@/lib/platform/network";
import { isSecretLogKey } from "@/lib/log-secret-policy";
import type { OutputType, Step, Trigger, WorkflowInput } from "./types";

export class WorkflowError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 404 | 409 | 429 = 400) {
    super(message);
  }
}

function invalid(): never {
  throw new WorkflowError("Check the workflow name, trigger and steps.");
}

function fields(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).some(key => Object.hasOwn(Object.prototype, key)
      || key === "prototype" || (allowed && !allowed.includes(key)))) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value.trim();
}

// These free-text fields appear in read responses. Keep recognisable pasted
// credentials and destinations out of them, including nested branch rules.
function publicText(value: unknown) {
  const input = text(value, 80);
  if (input.includes("://") || redactErrorMessage(input, "") !== input
    || /\b(?:password|token|secret|api[_-]?key|(?:switchyard_)?session(?:[_-]?id)?|cookie)\s*[:=]/i.test(input)) {
    throw new WorkflowError("Keep credentials and URLs out of names and comparison values.");
  }
  return input;
}

export function protectedField(key: string) {
  return isSecretLogKey(key) || /(?:cookie|session(?:_?id)?)$/i.test(key);
}

function field(value: unknown) {
  const key = text(value, 48);
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) || Object.hasOwn(Object.prototype, key)
    || key === "prototype" || protectedField(key)) invalid();
  return key;
}

function email(value: unknown) {
  const address = text(value, 254).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_%+-]*(?:\.[a-z0-9_%+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)
    || address.split("@")[0].length > 64
    || address.split("@")[1].split(".").some(label => label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    throw new WorkflowError("Use a single email address for each sender or recipient.");
  }
  return address;
}

function parseTrigger(value: unknown): Trigger {
  const { type } = fields(value);
  if (type === "cron") {
    const expression = text(fields(value, ["type", "expression"]).expression, 256);
    if (!validateCron(expression)) throw new WorkflowError("Enter a valid five-field UTC schedule.");
    return { type, expression };
  }
  if (type === "webhook") {
    fields(value, ["type"]);
    return { type };
  }
  if (type === "email") {
    const { address, allowedSenders } = fields(value, ["type", "address", "allowedSenders"]);
    if (!Array.isArray(allowedSenders) || !allowedSenders.length || allowedSenders.length > 30) invalid();
    return { type, address: email(address), allowedSenders: [...new Set(allowedSenders.map(email))] };
  }
  return invalid();
}

/** The trusted email forwarder signs the envelope after authenticating the sender. */
export function matchesEmail(trigger: Extract<Trigger, { type: "email" }>, payload: unknown): boolean {
  try {
    const { from, to } = fields(payload);
    return email(to) === trigger.address && trigger.allowedSenders.includes(email(from));
  } catch {
    return false;
  }
}

function destination(value: unknown) {
  try {
    return assertPublicUrl(text(value, 2048)).href;
  } catch {
    throw new WorkflowError("Use a public HTTP or HTTPS destination without credentials.");
  }
}

function parseSteps(input: unknown, depth = 0, budget = { left: 24 }): Step[] {
  if (!Array.isArray(input) || (!depth && !input.length) || depth > 4 || input.length > budget.left) invalid();
  budget.left -= input.length;
  return input.map((value): Step => {
    const { type } = fields(value);
    switch (type) {
      case "http": {
        const { url, method } = fields(value, ["type", "url", "method"]);
        if (method !== "GET" && method !== "POST") invalid();
        return { type, url: destination(url), method };
      }
      case "notification": {
        const { url, message } = fields(value, ["type", "url", "message"]);
        return { type, url: destination(url), message: text(message, 1024) };
      }
      case "internal": {
        const { action, field: key } = fields(value, ["type", "action", "field"]);
        if (action !== "record" && action !== "require-field") invalid();
        return { type, action, field: field(key) };
      }
      case "ai": {
        const { prompt, schema, localOnly } = fields(value, ["type", "prompt", "schema", "localOnly"]);
        const entries = Object.entries(fields(schema));
        if (typeof localOnly !== "boolean" || !entries.length || entries.length > 12) invalid();
        const output: Record<string, OutputType> = {};
        for (const [key, kind] of entries) {
          if (kind !== "string" && kind !== "boolean" && kind !== "number") invalid();
          if (key !== field(key)) invalid();
          output[key] = kind;
        }
        const template = text(prompt, 2048);
        // Use the same field policy as conditions and internal actions.
        for (const match of template.matchAll(promptField)) field(match[1]);
        return { type, prompt: template, schema: output, localOnly };
      }
      case "condition": {
        const rule = fields(value, ["type", "field", "equals", "then", "else"]);
        const then = parseSteps(rule.then, depth + 1, budget);
        const otherwise = parseSteps(rule.else, depth + 1, budget);
        if (!then.length && !otherwise.length) invalid();
        return { type, field: field(rule.field), equals: publicText(rule.equals), then, else: otherwise };
      }
      default:
        return invalid();
    }
  });
}

export function parseSecret(secret: unknown): string {
  if (typeof secret !== "string" || !/^[a-zA-Z0-9_-]{32,128}$/.test(secret)) {
    throw new WorkflowError("Use a 32 to 128 character base64url signing key.");
  }
  return secret;
}

export const promptField = /\{\{([a-zA-Z][a-zA-Z0-9_]{0,47})\}\}/g;

export function validateWorkflow(input: unknown): WorkflowInput {
  const { name, trigger, steps, webhookSecret } = fields(input, ["name", "trigger", "steps", "webhookSecret"]);
  const parsed: WorkflowInput = { name: publicText(name), trigger: parseTrigger(trigger), steps: parseSteps(steps) };
  if (webhookSecret !== undefined) {
    if (parsed.trigger.type === "cron") invalid();
    parsed.webhookSecret = parseSecret(webhookSecret);
  }
  return parsed;
}
