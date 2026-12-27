import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ActionReceipt } from "@/lib/agent-runtime/receipts";
import { RECEIPT_LIMIT } from "@/lib/agent-runtime/types";
import { ActionReceipts, ReceiptList } from "./ActionReceipts";

const entry: ActionReceipt = {
  approvalId: "d409ebdc-1d6e-417b-bda6-dd196eb5aadb", actorId: "alice-id", role: "editor",
  projectId: "p", environmentId: "prod", targetType: "compose", targetId: "orders",
  operation: "service.deploy", decision: "approved", decidedAt: "2026-01-01T00:00:00Z", outcome: "unconfirmed",
};

describe("Agent action receipts", () => {
  it("shows the retention limit even when collapsed", () => {
    const html = renderToStaticMarkup(createElement(ActionReceipts, { projectId: "p" }));
    expect(html).toContain(`Deleting a chat keeps up to ${RECEIPT_LIMIT}`);
    expect(html).toContain("Receipts exclude chat text");
    expect(html).not.toContain("Loading receipts");
  });

  it.each([
    ["unconfirmed", "Execution unconfirmed"],
    ["failed", "Check for partial changes"],
    ["not_sent", "Request not sent"],
    ["acknowledged", "Request dispatched. Result unverified."],
  ] as const)("reports %s without claiming a deployment succeeded", (outcome, message) => {
    const html = renderToStaticMarkup(createElement(ReceiptList, { receipts: [{ ...entry, outcome }] }));
    for (const text of [entry.approvalId, "prod", "orders", "alice-id", "editor", entry.decidedAt, message]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/success|deployed|<button/i);
  });
});
