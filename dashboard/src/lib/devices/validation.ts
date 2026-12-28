import "server-only";
import { isIP } from "node:net";
import { z } from "zod";
import { validInferenceText } from "../ai-completion";
import { containsSwitchyardCredential } from "../credential-pattern";
import { readJson } from "../platform/api";
import type { DeviceAction, Machine, Report, Task, WorkerAction } from "./types";

export class DeviceError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: "not_dispatched") { super(message); }
}

export const invalidCredential = () => new DeviceError("Invalid or expired credentials.", 401);
export const denied = () => new DeviceError("Access denied.", 403);
export const scopeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(value => !containsSwitchyardCredential(value));
const uuid = z.uuidv4();
const noControl = (value: string) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
const label = (max: number) => z.string().min(1).max(max).refine(noControl)
  .refine(value => !!value.trim() && value === value.trim());
const model = label(200);

const machine: z.ZodType<Machine> = z.strictObject({
  platform: label(32), arch: label(32), cpus: z.int().min(1).max(65536),
  ramBytes: z.int().nonnegative(), freeRamBytes: z.int().nonnegative(),
  diskBytes: z.int().nonnegative(), freeDiskBytes: z.int().nonnegative(),
  ip: z.string().max(45).refine(value => !value.includes("%") && !!isIP(value)),
  portable: z.literal(true).optional(), docker: z.boolean(), gpu: label(200).optional(),
  models: z.array(model).max(128), slots: z.int().min(1).max(16),
}).refine(m => (!m.portable || m.docker) && m.freeRamBytes <= m.ramBytes && m.freeDiskBytes <= m.diskBytes);

// Keep the detached worker protocol narrow. Only a public Hub image name and
// the container's TCP port cross this boundary. Never accept run options.
const image = z.string().max(255)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)?(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})?$/)
  .refine(value => !value.includes("/") || !/^(?:localhost|[^/]*\.[^/]*)\//.test(value));
const text = z.string().refine(validInferenceText);
export const taskSchema: z.ZodType<Task> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("app"), image, port: z.int().min(1).max(65535) }),
  z.strictObject({ kind: z.literal("ai"), model, prompt: text }),
]);

const grant = {
  deviceId: uuid, ttlHours: z.int().min(1).max(8760).optional(),
  roles: z.array(z.enum(["host", "pool", "delegate", "failover"])).max(4),
  projectIds: z.array(scopeId).max(256),
};
export const appPath = z.string().max(2048).regex(/^\/(?!\/)[!-~]*$/).refine(path => !/[\\#]/.test(path));

export function encodedBytes(limit: number) {
  return z.string().refine(s => s.length <= Math.ceil(limit / 3) * 4 &&
    Buffer.byteLength(s, "base64") <= limit && Buffer.from(s, "base64").toString("base64") === s);
}

export const deviceAction: z.ZodType<DeviceAction> = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("invite") }),
  z.strictObject({ action: z.literal("approve"), ...grant }),
  z.strictObject({ action: z.literal("configure"), ...grant, keepExpiry: z.literal(true).optional() })
    .refine(input => !input.keepExpiry || input.ttlHours === undefined),
  z.strictObject({ action: z.literal("drain"), deviceId: uuid }),
  z.strictObject({ action: z.literal("revoke"), deviceId: uuid }),
  z.strictObject({ action: z.literal("run"), projectId: scopeId, deviceId: uuid.optional(), task: taskSchema,
    portable: z.literal(true).optional() }).refine(r => !r.portable || r.task.kind === "app"),
  z.strictObject({ action: z.literal("resume"), jobId: uuid }),
  z.strictObject({ action: z.literal("move"), jobId: uuid, deviceId: uuid.optional() }),
  z.strictObject({ action: z.literal("request"), jobId: uuid, path: appPath,
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    contentType: z.string().max(1024).regex(/^[ -~]+$/).optional(),
    body: encodedBytes(64 * 1024).refine(s => !containsSwitchyardCredential(Buffer.from(s, "base64").toString())).optional(),
  }).refine(r => !r.body || (r.method !== "GET" && r.method !== "HEAD")),
  z.strictObject({ action: z.literal("cancel"), jobId: uuid }),
]);

const fence = { jobId: uuid, leaseId: uuid };
const report: z.ZodType<Report> = z.discriminatedUnion("status", [
  z.strictObject({ ...fence, status: z.literal("ready"), port: z.int().min(1024).max(65535), lan: z.boolean().optional() }),
  z.strictObject({ ...fence, status: z.literal("failed") }),
  z.strictObject({ ...fence, status: z.literal("done"), result: text }),
]);
export const workerAction: z.ZodType<WorkerAction> = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("join"), name: label(100), machine }),
  z.strictObject({ action: z.literal("poll"), machine, reports: z.array(report).max(16) }),
  z.strictObject({ action: z.literal("resume") }),
  z.strictObject({ action: z.literal("leave") }),
]);

export async function parseInput<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  try {
    const value = await readJson(request);
    // Never allow a pasted membership credential to become a model, display
    // name, prompt or result in another user's view of a device.
    if (containsSwitchyardCredential(JSON.stringify(value))) throw new Error();
    return schema.parse(value);
  } catch {
    // Validation and JSON errors can contain verbatim inputs.
    throw new DeviceError("Check the submitted fields and use JSON up to 128 KiB.");
  }
}
