import { describe, expect, it } from "vitest";
import { redactCall, redactPII, rememberCapture } from "./redact";
import type { SimulationResult } from "./types";

describe("call transcript redaction", () => {
  it.each([
    "+1 (212) 555-0147",
    "212.555.0147",
    "2125550147",
    "+44 20 7946 0958",
    "(212) 555-0147 ext. 28",
    "２１２\u200b–５５５–０１４７",
    "212\u00ad555\u00ad0147",
    "two one two, five five five, oh one four seven",
    "123-45-6789",
    "123 45 6789",
    "123456789",
    "4111 1111 1111 1111",
    "3782-822463-10005",
    "4000000000000000006",
  ])("masks every digit in %s without dropping adjacent text", (value) => {
    const masked = redactPII(`Urgent: ${value}, please call back.`);
    expect(masked).toMatch(/^Urgent: \[(?:phone|SSN|card)\], please call back\.$/);
    expect(redactPII(masked)).toEqual(masked);
  });

  it("masks multiple kinds of PII in one utterance, including email aliases", () => {
    const masked = redactPII(
      "Email A.Smith+bookings@sub.example.org or first_last@example.test.\n" +
      "Callback (212) 555-0147. SSN 123-45-6789. Card 4111-1111-1111-1111.",
    );
    expect(masked).not.toMatch(/smith|bookings|first_last|example|@|\d/i);
    expect(masked).toContain("Callback");
    expect(redactPII(masked)).toEqual(masked);
  });

  it("preserves non-sensitive intake information", () => {
    const text = "Dispatch 2 technicians by 14:30 for job #451. Kitchen leak, urgent!";
    expect(redactPII(text)).toEqual(text);
    expect(redactPII("")).toEqual("");
  });

  it("removes credentials and provider IDs without retaining their values", () => {
    const masked = redactPII("Bearer private-auth; password=do-not-store " +
      "https://u:pass@example.org CAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(masked).not.toMatch(/private-auth|do-not-store|u:pass|CAaaaa/);
    expect(masked).toContain("[secret]");
    expect(masked).toContain("[provider ID]");
  });

  it("masks quoted credentials, short PINs and card verification codes", () => {
    const text = `passcode is "blue jay" api_key='red fox' cvv: 739 PIN is 4858 DOB: 2/3/95 ana @ example.test`;
    expect(redactPII(text)).toBe("[secret] [secret] [private] [private] [private] [email]");
  });

  it("masks labelled identifiers and spoken dates without losing the task or tax year", () => {
    const text = "Tax 2025, tax ID: YB-123, patient number is XY1234, account ending in 4492. " +
      "Born on March 5th, 1980. Birth date: 3/5/80.";
    expect(redactPII(text)).toBe("Tax 2025, [private], [private], [private]. [private]. [private].");
  });

  it("remembers corrected answers by custom label without serializing them or touching other calls", () => {
    const field = { key: "field1", label: "Patient name", required: true };
    const result: SimulationResult = {
      transcript: [
        { role: "caller", text: "Patient name: Ana Bell." },
        { role: "caller", text: "Correction: Ana Lane." },
      ],
      fields: { field1: "Ana Lane", notes: "ANA   BELL wants a checkup" },
      activeNode: "complete", afterHours: false, escalation: null, missed: false,
    };
    rememberCapture(result.fields, field, "Ana Bell");
    rememberCapture(result.fields, field, "Ana Lane");
    const safe = redactCall(result);
    expect(safe.fields).toEqual({ field1: "[name]", notes: "[name] wants a checkup" });
    expect(JSON.stringify(safe)).not.toMatch(/Ana|Bell|Lane/i);
    expect(redactCall({ ...result, fields: { jobType: "Ana Bell" } }).fields.jobType).toBe("Ana Bell");
  });

  it("keeps the appointment date in the ticket and masks private dates", () => {
    const result: SimulationResult = {
      transcript: [], fields: { date: "2026-12-29" },
      activeNode: "complete", afterHours: false, escalation: null, missed: false,
    };
    expect(redactCall(result).fields.date).toBe("2026-12-29");
    rememberCapture(result.fields, { key: "date", label: "Date of birth", required: true }, result.fields.date);
    expect(redactCall(result).fields.date).toBe("[private]");
  });

  it("fails closed when a caller repeats too many different private answers", () => {
    const result: SimulationResult = {
      transcript: [{ role: "caller", text: "Ana Bell" }], fields: { notes: "Ana Bell" },
      activeNode: "complete", afterHours: false, escalation: null, missed: false,
    };
    for (let n = 0; n < 300; n++) {
      rememberCapture(result.fields, { key: "name", label: "Caller", required: true }, `Ana Bell ${n}`);
    }
    const safe = redactCall(result);
    expect(safe.fields.notes).toBe("[private]");
    expect(safe.transcript[0].text).toBe("[private]");
  });

  it("scrubs captured literals in notes and both speakers' turns while preserving the original preview", () => {
    const preview: SimulationResult = {
      fields: {
        caller_name: "Jo (Jay) Smith", serviceAddress: "12 Park Rd.", callback: "555",
        jobType: "heating", urgency: "normal", notes: "JO (JAY) SMITH at 12 Park Rd. needs heating",
      },
      transcript: [
        { role: "caller", text: "Jo (Jay) Smith. Heating issue at 12 Park Rd." },
        { role: "agent", text: "Thanks, Jo (Jay) Smith. I'll call you at 555." },
      ],
      activeNode: "capture", afterHours: false, escalation: null, missed: false,
    };
    const safe = redactCall(preview);
    expect(safe.transcript).toEqual([
      { role: "caller", text: "[name]. Heating issue at [address]" },
      { role: "agent", text: "Thanks, [name]. I'll call you at [phone]." },
    ]);
    expect(safe.fields).toEqual({
      caller_name: "[name]", serviceAddress: "[address]", callback: "[phone]",
      jobType: "heating", urgency: "normal", notes: "[name] at [address] needs heating",
    });
    expect(preview.fields.callback).toBe("555");
    expect(preview.transcript[1].text).toContain("555");
    expect(redactCall(safe)).toEqual(safe);
  });
});
