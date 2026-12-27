import { isUtf8 } from "node:buffer";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";

import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import { createTextRedactor } from "../../../dashboard/src/lib/error-redaction.js";
import { UserError } from "./errors.js";

export const MAX_APP_INPUT = 64 * 1024;
const MAX_REPLY = 4 * 1024 * 1024;
const PREVIEW = 8192;

const input = z.object({
  action: z.literal("request"),
  jobId: z.string().uuid(),
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().max(2048).regex(/^\/(?!\/)[!-~]*$/).refine(value => !/[#\\]/.test(value)),
  contentType: z.string().max(128)
    .regex(/^(?:text\/plain|application\/(?:json|x-www-form-urlencoded))(?:; *charset=utf-8)?$/i).optional(),
  body: z.string().refine(value => Buffer.byteLength(value) <= MAX_APP_INPUT && !/\p{Cs}/u.test(value)).optional(),
}).strict().refine(value => !["GET", "HEAD"].includes(value.method) || value.body === undefined);

function sensitive(value: string) {
  // Check common escapes before encoding a body or sharing untrusted text.
  const plain = value.replace(/(?:%|\\u00)([a-f0-9]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
  const redact = createTextRedactor([process.env.SWITCHYARD_SESSION_COOKIE, process.env.SWITCHYARD_TEAM_TOKEN], "");
  const check = (text: string) => containsSwitchyardCredential(text) || redact(text) !== text ||
    /\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{20,}|switchyard_session\s*=|-----BEGIN [^-\r\n]*PRIVATE KEY-----/i.test(text) ||
    /["'](?:[\w-]*[_-])?(?:token|password|secret|api[_-]?key|private[_-]?key)["']\s*:/i.test(text);
  return check(value) || (value !== plain && check(plain));
}

// CLI stdin and MCP arguments are plain UTF-8. Only the trusted transport
// builds the base64 wire format, after checking the clear text for secrets.
export function appRequest(body: unknown) {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new UserError("Use a job ID, an app path starting with / and up to 64 KiB of UTF-8 for writes.");
  const request = parsed.data;
  if (sensitive(request.path) || sensitive(request.body ?? "")) throw new UserError("Keep credentials out of app requests.");
  return { ...request, body: request.body === undefined ? undefined : Buffer.from(request.body).toString("base64") };
}

// Never return raw response headers, binary data or terminal control codes
// to an agent. Truncate only after screening text, including the cut point.
export const appReply = z.object({
  status: z.number().int().min(200).max(599).refine(status => status < 300 || status === 304 || status >= 400),
  headers: z.record(z.string()),
  body: z.string().max(4 * Math.ceil(MAX_REPLY / 3)),
}).transform(({ status, headers, body }, ctx) => {
  const bytes = Buffer.from(body, "base64");
  if (bytes.length > MAX_REPLY || bytes.toString("base64") !== body) {
    ctx.addIssue({ code: "custom", message: "Invalid app reply." });
    return z.NEVER;
  }
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  const mime = type?.split(";", 1)[0]?.trim().toLowerCase();
  const contentType = mime && /^[a-z0-9.+-]{1,32}\/[a-z0-9.+-]{1,96}$/.test(mime) ? mime : undefined;
  const meta = { status, contentType, bytes: bytes.length };
  if (!bytes.length) return meta;
  if ((type && !contentType?.match(/^(?:text\/|application\/(?:[\w.+-]+\+)?(?:json|xml|javascript)$)/)) ||
      bytes.includes(0) || !isUtf8(bytes)) return { ...meta, omitted: "binary" };
  const text = stripVTControlCharacters(bytes.toString("utf8"))
    .replace(/(?![\r\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
  // Look beyond the visible limit by more than one maximum session cookie,
  // keeping credential scans bounded even for multi-megabyte responses.
  if (sensitive(text.slice(0, PREVIEW * 3))) return { ...meta, omitted: "sensitive" };
  const untrustedText = text.slice(0, PREVIEW).replace(/\p{Cs}$/u, "");
  return { ...meta, untrustedText, truncated: text.length > PREVIEW };
});
