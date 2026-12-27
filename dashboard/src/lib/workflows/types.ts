// This module contains only client-safe data contracts.
export type Trigger =
  | { type: "cron"; expression: string }
  | { type: "webhook" }
  | { type: "email"; address: string; allowedSenders: string[] };

export type OutputType = "string" | "number" | "boolean";

export type Step =
  | { type: "http"; method: "GET" | "POST"; url: string }
  | { type: "notification"; url: string; message: string }
  | { type: "internal"; action: "record" | "require-field"; field: string }
  | { type: "ai"; prompt: string; schema: Record<string, OutputType>; localOnly: boolean }
  | { type: "condition"; field: string; equals: string; then: Step[]; else: Step[] };

export interface WorkflowInput {
  name: string;
  trigger: Trigger;
  steps: Step[];
  /** Write only. Provision the same 32 to 128 character base64url value on the sender. */
  webhookSecret?: string;
}

export interface Workflow extends Omit<WorkflowInput, "webhookSecret"> {
  id: string;
  paused: boolean;
  updatedAt: string;
  nextRun: string | null;
  keyVersion: number;
}

export interface StepTrace {
  path: string;
  type: Step["type"];
  status: "running" | "succeeded" | "failed" | "skipped" | "simulated";
  durationMs: number;
  detail: string;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  dryRun: boolean;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  durationMs: number;
  payload: "[redacted]";
  steps: StepTrace[];
}
