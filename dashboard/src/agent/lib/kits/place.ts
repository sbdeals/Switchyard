/**
 * Where the owner lives, from what their browser says about itself: their
 * language and their clock. The apps want to know the country, the money and
 * how dates are written, and nobody should have to fill in a form for that.
 */

export interface Place {
  /** "en" */
  language: string;
  /** "NL" */
  country: string;
  timeZone: string;
  /** "EUR" */
  currency: string;
  units: "metric" | "us_customary";
  /** How a date is written there: "DMY". */
  dates: "DMY" | "MDY" | "YMD";
}

const EURO = "AD AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC MT NL PT SI SK SM VA XK";
const MONEY: Record<string, string> = {
  ...Object.fromEntries(EURO.split(" ").map((country) => [country, "EUR"])),
  AE: "AED", AR: "ARS", AU: "AUD", BD: "BDT", BR: "BRL", CA: "CAD", CH: "CHF", CL: "CLP", CN: "CNY", CO: "COP", CZ: "CZK", DK: "DKK", EG: "EGP", GB: "GBP", HK: "HKD", HU: "HUF",
  ID: "IDR", IL: "ILS", IN: "INR", IS: "ISK", JP: "JPY", KE: "KES", KR: "KRW", LI: "CHF", MA: "MAD", MX: "MXN", MY: "MYR", NG: "NGN", NO: "NOK", NZ: "NZD", PE: "PEN", PH: "PHP", PK: "PKR",
  PL: "PLN", RO: "RON", RS: "RSD", SA: "SAR", SE: "SEK", SG: "SGD", TH: "THB", TR: "TRY", TW: "TWD", UA: "UAH", VN: "VND", ZA: "ZAR",
};

const orNull = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };

/** The clocks that people in this country use. Not in every list of types yet. */
function clocksOf(country: string): string[] {
  const locale = new Intl.Locale(`und-${country}`) as Intl.Locale & { getTimeZones?: () => string[]; timeZones?: string[] };
  // An old name of a country, such as UK, turns into the present one.
  return locale.region === country ? locale.getTimeZones?.() ?? locale.timeZones ?? [] : [];
}

const LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/** Somebody in Amsterdam may well have an American computer: the clock knows better than the language. */
function countryOf(spoken: string, clock: string): string {
  if (clocksOf(spoken).includes(clock)) return spoken;
  for (const first of LETTERS) for (const second of LETTERS) if (clocksOf(first + second).includes(clock)) return first + second;
  return spoken;
}

export function placeOf(language: unknown, timeZone: unknown): Place {
  const spoken = (typeof language === "string" ? orNull(() => new Intl.Locale(language).maximize()) : null) ?? new Intl.Locale("en-US").maximize();
  // The same clock can have two names. This gives the one that the lists use.
  const clock = (typeof timeZone === "string" && timeZone ? orNull(() => new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone) : null) ?? "UTC";
  const country = countryOf(spoken.region ?? "US", clock);
  const order = new Intl.DateTimeFormat(`${spoken.language}-${country}`, { dateStyle: "short" }).formatToParts(new Date())
    .flatMap(({ type }) => (type === "day" || type === "month" || type === "year" ? [type[0].toUpperCase()] : [])).join("");
  return {
    language: spoken.language, country, timeZone: clock,
    currency: MONEY[country] ?? "USD",
    units: ["US", "LR", "MM"].includes(country) ? "us_customary" : "metric",
    dates: order === "MDY" || order === "YMD" ? order : "DMY",
  };
}

const READS: Record<string, string> = { en: "eng", de: "deu", fr: "fra", it: "ita", es: "spa" };

/** The languages in which scans are read. These five come with it, and English is everywhere. */
export const scanLanguages = (language: string): string => [...new Set([READS[language] ?? "eng", "eng"])].join("+");
