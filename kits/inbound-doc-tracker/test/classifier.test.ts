import { expect, it } from "vitest";
import { classify } from "../src/classifier.js";
import { createAI } from "../src/ai.js";
import { intake } from "../src/intake.js";

const ai = createAI({});
const sender = "Theo Lee <theo@example.test>";

it.each([
  ["W-2", "Tax year: 2024\nSSN: ***-**-0001"],
  ["1099-NEC", "Year 2025, EIN: 12-3456789"],
  ["Invoice", "Total: 99.99\nDue: 2026-10-31"],
  ["Bank Statement", "Statement for April"],
  ["Contract", "Signed by: Theo Lee"],
  ["Engagement Letter", "Signature: Theo Lee"],
  ["Other", "Please review this document"],
])("extracts %s fields from local email content", async (subject, body) => {
  const { document, payload } = intake("email", { sender, subject, body });
  expect(await classify(ai, document, payload)).toEqual({
    documentType: subject.split("-NEC")[0],
    clientName: "Theo Lee", requestedAction: expect.any(String), missingItems: [],
    confidence: expect.any(Number), summary: expect.any(String),
  });
});

it.each([
  ["Invoice", "Details to follow", ["Missing amount", "Missing due date"]],
  ["Contract", "Not signed", ["Missing signature"]],
  ["Contract", "Signature: ______", ["Missing signature"]],
  ["Engagement Letter", "Signature pending", ["Missing signature"]],
  ["W2", "Year 2025", ["Missing EIN/SSN last 4"]],
  ["1099", "EIN last 4: 2025", ["Missing tax year"]],
  ["1099", "SSN missing. Year 2025", ["Missing EIN/SSN last 4"]],
])("identifies specific missing fields for %s", async (subject, body, missingItems) => {
  const { document, payload } = intake("email", { sender, subject, body });
  expect((await classify(ai, document, payload)).missingItems).toEqual(missingItems);
});

it("accepts attachment metadata only, and does not infer text from binary data", async () => {
  const { document, payload } = intake("email", {
    sender, subject: "Please review",
    attachments: [
      { filename: "contract.pdf", size: 1234 },
      { filename: "scan", contentBase64: Buffer.from("\0Signed by Theo").toString("base64") },
    ],
  });
  expect(await classify(ai, document, payload)).toMatchObject({
    documentType: "Contract", missingItems: ["Missing signature"],
  });
});
