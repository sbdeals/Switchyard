import type { CallAgent, CaptureField, SimulationResult } from "./types";

// Browser-safe so the preview and the server-side storage boundary agree.
// Normalize compatibility digits, invisible separators and common dash forms
// before matching. Match the whole digit run, even for an invalid card number.
export function redactPII(text: string): string {
  return text.normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\b(?:CA|AC|SK)[0-9a-f]{32}\b/gi, "[provider ID]")
    .replace(/\b(?:bearer|basic)\s+[\w.~+/=-]+/gi, "[secret]")
    .replace(/\b(?:pass(?:word|code)|api[_ -]?key|\w*secret|\w*token)["']?(?:\s*[:=]\s*|\s+is\s+)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"',;]+)/gi, "[secret]")
    .replace(/\b(?:cvv|cvc|pin)(?:\s*(?:is|[:=]))?\s*\p{Nd}+/giu, "[private]")
    .replace(/\b(?:dob|date of birth|birth\s*date|birthday|born)(?:\s*(?:is|on|[:=]))?\s*(?:\p{Nd}{1,4}[-./]\p{Nd}{1,2}[-./]\p{Nd}{1,4}|\p{L}{3,10}\s+\p{Nd}{1,2}(?:st|nd|rd|th)?,?\s+\p{Nd}{4})/giu, "[private]")
    .replace(/(:\/\/)[^\s/@]+@/g, "$1[secret]@")
    .replace(/(?<![^\s<>()\[\],;:"@])[^\s<>()\[\],;:"@]+\s*@\s*[^\s<>()\[\],;:"@]+/gu, "[email]")
    .replace(/\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)[\s,-]+){6,}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/gi, "[phone]")
    .replace(/(?:\+\s*)?\(?\p{Nd}(?:[\s()./\p{Pd}]*\p{Nd}){6,}(?:\s*(?:ext\.?|x)\s*\p{Nd}+)?/giu, (number) => {
      const count = number.match(/\p{Nd}/gu)!.length;
      if (count === 9) return "[SSN]";
      if (count >= 13 && !number.startsWith("+")) return "[card]";
      return "[phone]";
    })
    // Short alphanumeric chart and account IDs often lack a dedicated
    // capture field. Scrub labelled identifiers from notes and speech too.
    .replace(/\b(?:patient|member|policy|insurance|account|acct|routing|tax id|passport|ssn)\b(?:\s*(?:id|no\.?|number|ending in))?(?:\s*(?:is|[:=#]))?\s*(?=[\p{L}-]*\p{Nd})[\p{L}\p{Nd}-]+/giu, "[private]");
}

function fieldMask(key: string): string | null {
  const normalized = key.normalize("NFKC").replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (/email/.test(normalized)) return "[email]";
  if (/phone|callback|mobile|telephone/.test(normalized)) return "[phone]";
  if (/name|^caller$/.test(normalized)) return "[name]";
  if (/address|street|postal|zipcode|^zip$/.test(normalized)) return "[address]";
  if (/ssn|socialsecurity|taxid/.test(normalized)) return "[SSN]";
  if (/card|cvv|cvc/.test(normalized)) return "[card]";
  if (/account|routing|birth|dob$|pass(word|code|port)|secret|token|apikey|^pin$|(?:patient|member|insurance|policy)(?:id|number|no$)/.test(normalized)) return "[private]";
  return null;
}

// A corrected answer replaces the value in the ticket, but the first answer
// still appears in the transcript. Keep those literals only for the lifetime
// of the ephemeral preview, outside any serializable return value.
type Capture = { key: string; value: string; mask: string };
const history = new WeakMap<Record<string, string>, Capture[]>();

export function rememberCapture(fields: Record<string, string>, field: CaptureField, value: string) {
  const mask = fieldMask(field.key) ?? fieldMask(field.label);
  if (!mask) return;
  const captures = history.get(fields) ?? [];
  captures.push({ key: field.key, value, mask });
  history.set(fields, captures);
}

/** Mask captured names and addresses in every turn, including agent echoes
 * and freeform notes. Dynamic patterns consist of escaped literals only. */
export function redactCall<T extends SimulationResult>(call: T): T {
  const entries = Object.entries(call.fields);
  const captures = history.get(call.fields) ?? [];
  const masks = new Map(captures.map(({ key, mask }) => [key, mask]));
  const literals = new Map<string, string>();
  function remember(value: string, mask: string) {
    const literal = redactPII(value).trim();
    if (literal && literal !== mask) literals.set(literal, mask);
  }
  for (const { value, mask } of captures) remember(value, mask);
  for (const [key, value] of entries) {
    const mask = masks.get(key) ?? fieldMask(key);
    if (mask) {
      masks.set(key, mask);
      remember(value, mask);
    }
  }
  // One message can repeat a custom label many times. Bound both pattern
  // count and normalized length, and fail closed on a pathological transcript.
  if (literals.size > 256 || [...literals.keys()].some(literal => literal.length > 2048)) {
    return {
      ...call,
      transcript: call.transcript.map(({ role }) => ({ role, text: "[private]" })),
      fields: Object.fromEntries(entries.map(([key]) => [key, masks.get(key) ?? "[private]"])),
    };
  }
  const replacements = [...literals].map(([literal, mask]) => {
    const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return { pattern: new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu"), mask, literal };
  }).sort((a, b) => b.literal.length - a.literal.length);
  function clean(text: string) {
    let safe = redactPII(text);
    for (const { pattern, mask } of replacements) safe = safe.replace(pattern, mask);
    return safe;
  }
  return {
    ...call,
    transcript: call.transcript.map(({ role, text }) => ({ role, text: clean(text) })),
    fields: Object.fromEntries(entries.map(([key, value]) => {
      // Preserve scheduling dates, never dates collected under a private label.
      const date = key === "date" && /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(value);
      return [key, masks.get(key) ?? (date ? value : clean(value))];
    })),
  };
}

/** Agent configuration is operator-authored, but sample contact details or
 * credentials pasted into prompts must not end up on the disposition board. */
export function redactAgent(agent: CallAgent): CallAgent {
  return {
    ...agent,
    name: redactPII(agent.name),
    greeting: redactPII(agent.greeting),
    persona: redactPII(agent.persona),
    escalation: { ...agent.escalation, keywords: agent.escalation.keywords.map(redactPII) },
    fields: agent.fields.map((field) => ({ ...field, label: redactPII(field.label) })),
  };
}
