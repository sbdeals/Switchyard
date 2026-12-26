import { afterEach, expect, it, vi } from "vitest";
import { Alerts } from "../src/alerts.js";
import { intake, simulate } from "../src/intake.js";
import { transition } from "../src/model.js";
import { MemoryStore } from "../src/store.js";
import { sendWebhook } from "../src/webhook.js";

vi.mock("../src/webhook.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/webhook.js")>(),
  sendWebhook: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("times SLA against the latest stage and excludes completed work", async () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const minute = 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const store = new MemoryStore();
  const alerts = new Alerts(store, {});
  const { document } = await store.insert(intake("email", simulate({ type: "Invoice" })));
  const change = (status: "in_review" | "classifying" | "completed") =>
    store.edit(document.id, state => transition(state, status, "test", new Date().toISOString()));
  vi.setSystemTime(start + 30 * minute);
  await change("classifying");
  await change("in_review");
  vi.setSystemTime(start + 89 * minute);
  expect(await alerts.sweep()).toMatchObject({ activeAlerts: 0 });
  vi.setSystemTime(start + 90 * minute);
  expect(await alerts.sweep()).toMatchObject({ activeAlerts: 1, created: 1 });
  await change("completed");
  vi.setSystemTime(start + 180 * minute);
  expect(await alerts.sweep()).toMatchObject({ activeAlerts: 0, created: 0 });
});

it("retries a failed webhook on the next minute and stops after success", async () => {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(sendWebhook).mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce();
  const store = new MemoryStore();
  const alerts = new Alerts(store, { ALERT_WEBHOOK_URL: "http://receiver", SLA_STALLED_MINUTES: "0" });
  await store.insert(intake("email", simulate({ type: "Invoice" })));
  await alerts.sweep();
  await alerts.sweep();
  expect(sendWebhook).toHaveBeenCalledTimes(1);
  vi.setSystemTime(start + 60_000);
  await alerts.sweep();
  vi.setSystemTime(start + 120_000);
  await alerts.sweep();
  expect(sendWebhook).toHaveBeenCalledTimes(2);
  expect(await store.alerts()).toMatchObject([{ deliveredAt: expect.any(String), nextAttemptAt: null }]);
});
