import { BlockList, isIPv4 } from "node:net";
import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";

/** Defense in depth for review notes and exported text. Never use free text in AI prompts. */
export function redactPII(text: string): string {
  return text.normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\b(?:password|passcode|api[_ -]?key|access[_ -]?token)["']?\s*(?:[:=]|\bis\b)\s*(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"',;]+)/gi, "[secret]")
    // Start only at a token boundary so long memos aren't rescanned per byte.
    .replace(/(?<![^@\s,;<>"()])[^@\s,;<>"()]+[ \t]*@[ \t]*[^@\s,;<>"()]+/gu, address =>
      // Spaced email addresses need a domain to distinguish prices like "5 @ 10".
      !/[ \t]/.test(address) || /@.*\.\p{L}/u.test(address) ? "[email]" : address)
    .replace(/\b(?:iban\s*[:#]?\s*)?[A-Z]{2}\d{2}(?:[ \p{Pd}]?[A-Z\d]){11,30}\b/giu, "[account]")
    .replace(/\b(?:dob|date of birth)\s*(?:is|[:=])?\s*\p{Nd}{1,4}[-./]\p{Nd}{1,2}[-./]\p{Nd}{1,4}/giu, "[private]")
    .replace(/\+?\(?\p{Nd}(?:[\s().+\p{Pd}−/]*\p{Nd}){6,}(?:\s*(?:ext\.?|x)\s*\p{Nd}+)?/giu, "[number]")
    .replace(/\b(?:pin|cvv|cvc|security code)\b\s*(?:is|[:=#])?\s*\p{Nd}+/giu, "[private]")
    .replace(/\b(?:bank account|account|acct|routing|iban|ssn|card|tax id)\b\.?\s*(?:no\.?|number|id|ending in)?\s*[:=#-]?\s*(?=[a-z-]*\d)[a-z\d-]+/gi, "[account]");
}

const local = new BlockList();
local.addSubnet("127.0.0.0", 8);
local.addSubnet("10.0.0.0", 8);
local.addSubnet("172.16.0.0", 12);
local.addSubnet("192.168.0.0", 16);

/**
 * The server operator supplies a base URL only. Pin localhost to a literal and
 * compare canonical hosts so octal, integer and abbreviated IPv4 cannot slip in.
 */
export function aiEndpoint(baseURL: string | undefined, localOnly = true): URL | undefined {
  if (!baseURL) return;
  const parts = /^https?:\/\/(\[::1\]|[a-z\d.-]+)(?::[1-9]\d{0,4})?(?:\/v1)?\/?$/i.exec(baseURL);
  if (!parts || parts[0] !== baseURL) return;
  try {
    const url = new URL(baseURL);
    if (parts[1].toLowerCase() !== url.hostname) return;
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    if (url.hostname !== "[::1]" && !(isIPv4(url.hostname) && local.check(url.hostname))) {
      // Public opt-in only accepts TLS DNS names. Block special addresses at connection time.
      if (localOnly || url.protocol !== "https:" || url.hostname.length > 253 ||
          !/\.[a-z]{2,}$/.test(url.hostname) ||
          url.hostname.split(".").some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return;
    }
    url.pathname = "/v1/chat/completions";
    return url;
  } catch {
    return;
  }
}

const special = new BlockList();
special.addSubnet("0.0.0.0", 8);
special.addSubnet("100.64.0.0", 10);
special.addSubnet("169.254.0.0", 16);
special.addSubnet("192.0.0.0", 24);
special.addSubnet("192.0.2.0", 24);
special.addSubnet("192.88.99.0", 24);
special.addSubnet("198.18.0.0", 15);
special.addSubnet("198.51.100.0", 24);
special.addSubnet("203.0.113.0", 24);
special.addSubnet("224.0.0.0", 3);

/** HTTPS uses the validated address directly. No second DNS lookup or fallback address. */
export const publicLookup: LookupFunction = (hostname, _options, done) => {
  lookup(hostname, 4, (error, ip) => {
    if (error || !isIPv4(ip) || local.check(ip) || special.check(ip)) {
      done(new Error("Unreachable AI host"), "", 4);
    } else {
      done(null, ip, 4);
    }
  });
};
