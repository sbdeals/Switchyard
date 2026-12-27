import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ActionReceipt } from "@/lib/agent-runtime/receipts";
import { toolCatalog } from "@/lib/agent-runtime/tools/catalog";
import { RECEIPT_LIMIT } from "@/lib/agent-runtime/types";
import { ActionReceipts, checkedReceipts, ReceiptList } from "./ActionReceipts";

const entry: ActionReceipt = {
  approvalId: "d409ebdc-1d6e-417b-bda6-dd196eb5aadb", actorId: "alice-id", role: "editor",
  projectId: "p", environmentId: "prod", targetType: "compose", targetId: "orders",
  operation: "service.deploy", decision: "approved", decidedAt: "2026-01-01T00:00:00Z", outcome: "unconfirmed",
};
const tool = {
  approvalId: "fc369c48-26b7-4363-aff5-c28d85ba2d00", actorId: "alice-id", role: "editor",
  projectId: "p", targetType: "project", targetId: "p", operation: "list_apps",
  decision: "direct", decidedAt: "2026-01-01T00:00:00Z", outcome: "acknowledged",
} satisfies ActionReceipt;

describe("Agent action receipts", () => {
  it("shows the retention limit even when collapsed", () => {
    const html = renderToStaticMarkup(createElement(ActionReceipts, { projectId: "p" }));
    expect(html).toContain(`Deleting a chat keeps up to ${RECEIPT_LIMIT}`);
    expect(html).toContain("Receipts exclude chat text");
    expect(html).toContain("tool inputs and results");
    expect(html).not.toContain("Loading receipts");
  });

  it("shows catalog titles and the conversation scope without implying manual approval", () => {
    for (const { name, title } of toolCatalog) {
      const receipts = checkedReceipts([{ ...tool, operation: name }, entry], { projectId: "p" });
      const html = renderToStaticMarkup(createElement(ReceiptList, { receipts }));
      for (const text of [title, "Project <bdi>p</bdi> · All environments", "Allowed automatically", "Result unverified.", "Deploy", "prod"]) {
        expect(html).toContain(text);
      }
      expect(html).not.toMatch(/Run now|<button/i);
    }
  });

  it("accepts scoped tools alongside legacy actions and rejects mismatched responses", () => {
    const scope = { projectId: "p", environmentId: "prod" };
    const scoped = { ...tool, environmentId: "prod" };
    const receipts = checkedReceipts([scoped, entry], scope);
    expect(renderToStaticMarkup(createElement(ReceiptList, { receipts }))).not.toContain("All environments");
    for (const invalid of [
      tool, { ...scoped, environmentId: "other" }, { ...scoped, targetId: "other" },
      { ...scoped, projectId: "other", targetId: "other" }, { ...scoped, operation: "unknown" },
      { ...scoped, operation: "service.deploy" }, { ...entry, operation: "list_apps" },
    ]) {
      expect(() => checkedReceipts([invalid as ActionReceipt], scope)).toThrow("Invalid action receipts");
    }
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
