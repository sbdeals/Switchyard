import { describe, expect, it } from "vitest";
import { placeOf, scanLanguages } from "./place";

describe("where the owner lives", () => {
  it("believes the clock more than the language of the computer", () => {
    expect(placeOf("en-US", "Europe/Amsterdam")).toEqual({ language: "en", country: "NL", timeZone: "Europe/Amsterdam", currency: "EUR", units: "metric", dates: "DMY" });
    expect(placeOf("de", "Europe/Zurich")).toMatchObject({ language: "de", country: "CH", currency: "CHF" });
    expect(placeOf("en-GB", "Asia/Jerusalem")).toMatchObject({ country: "IL", currency: "ILS" });
    expect(placeOf("de-DE", "Europe/Berlin")).toMatchObject({ country: "DE" });
  });

  it("knows how dates and measures are written there", () => {
    expect(placeOf("en-US", "America/New_York")).toMatchObject({ country: "US", currency: "USD", units: "us_customary", dates: "MDY" });
    expect(placeOf("en-GB", "Europe/London")).toMatchObject({ currency: "GBP", dates: "DMY" });
    expect(placeOf("sv", "Europe/Stockholm")).toMatchObject({ country: "SE", dates: "YMD" });
  });

  it("takes a clock with an old and a new name", () => {
    expect(placeOf("en", "Asia/Kolkata").country).toBe("IN");
    expect(placeOf("uk", "Europe/Kyiv").country).toBe("UA");
  });

  it("makes something sensible of nothing", () => {
    expect(placeOf(undefined, undefined)).toMatchObject({ language: "en", country: "US", timeZone: "UTC" });
    expect(placeOf("not a language!", "Mars/Olympus")).toMatchObject({ language: "en", timeZone: "UTC" });
    expect(placeOf("fr-FR", "UTC")).toMatchObject({ country: "FR", currency: "EUR" });
  });

  it("reads papers in their language and in English", () => {
    expect([scanLanguages("de"), scanLanguages("en"), scanLanguages("nl")]).toEqual(["deu+eng", "eng", "eng"]);
  });
});
