import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { request, type RequestOptions } from "node:http";
import { infer } from "./ai";
import type { Step } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("node:http", () => ({ request: vi.fn() }));

const step: Extract<Step, { type: "ai" }> = {
  type: "ai", prompt: "{{priority}}", localOnly: true, schema: { urgent: "boolean" },
};

let response: string;
let body: string;
beforeEach(() => {
  vi.stubEnv("SWITCHYARD_WORKFLOW_AI_SOCKET", "/local.sock");
  vi.stubEnv("SWITCHYARD_WORKFLOW_AI_SHARED_SOCKET", "/shared.sock");
  vi.stubEnv("SWITCHYARD_WORKFLOW_AI_MODEL", "local-model");
  response = '{"urgent":true}';
  vi.mocked(request).mockImplementation(((options: RequestOptions, receive: (res: EventEmitter) => void) =>
    Object.assign(new EventEmitter(), {
      end(input: string) {
        body = input;
        const res = Object.assign(new EventEmitter(), { statusCode: 200, destroy() {} });
        receive(res);
        res.emit("data", Buffer.from(JSON.stringify({ response })));
        res.emit("end");
      },
    })) as typeof request);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("enforces local-only binding and sends a closed JSON schema to the adapter", async () => {
  expect(await infer(step, "high")).toEqual({ urgent: true });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({
    socketPath: "/local.sock", path: "/api/generate", method: "POST",
  }), expect.any(Function));
  expect(JSON.parse(body)).toMatchObject({
    prompt: "high", model: "local-model", stream: false,
    format: { required: ["urgent"], additionalProperties: false, properties: { urgent: { type: "boolean" } } },
  });
  vi.stubEnv("SWITCHYARD_WORKFLOW_AI_SOCKET", "");
  await expect(infer(step, "high")).rejects.toThrow("Inference failed.");
  expect(request).toHaveBeenCalledTimes(1);
  await infer({ ...step, localOnly: false }, "high");
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ socketPath: "/shared.sock" }), expect.any(Function));
});

it("rejects malformed, oversized and off-schema results without leaking model text", async () => {
  for (response of ["invalid secret", "null", '{"urgent":"private"}', '{"urgent":false,"extra":true}', "x".repeat(65536)]) {
    await expect(infer(step, "private")).rejects.toThrow(/^Inference failed\.$/);
  }
});
