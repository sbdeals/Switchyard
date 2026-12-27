import type { Engine } from "../engines.ts";

export type InputValue = string | number | boolean;
export interface BlueprintInput {
  key: string;
  label: string;
  type: "string" | "url" | "domain" | "email" | "secret" | "number" | "boolean";
  required?: boolean;
  default?: InputValue;
  placeholder?: string;
  description?: string;
}

export interface Position { x: number; y: number }
interface Resource {
  id: string;
  name: string;
  env?: Record<string, string>;
  notes?: string;
  position?: Position;
}

export interface BlueprintDatabase extends Resource {
  kind: Engine;
  dockerImage?: string;
  databaseName?: string;
  databaseUser?: string;
}

export type BlueprintSource =
  | { type: "docker"; image: string }
  | { type: "github"; repo: string; branch?: string }
  | { type: "compose"; yaml: string };

export interface BlueprintDomain { host: string; port?: number; https?: boolean; path?: string }
export interface BlueprintService extends Resource {
  role?: "input" | "ai" | "worker" | "api" | "dashboard" | "automation" | "media" | "web";
  source: BlueprintSource;
  port?: number;
  healthCheck?: { path?: string; port?: number; intervalSeconds?: number };
  domains?: BlueprintDomain[];
  volumes?: { name: string; mountPath: string }[];
}

export interface BlueprintConnection {
  from: string;
  to: string;
  label?: string;
  protocol?: string;
  envVar?: string;
}

export interface Blueprint {
  version: 1;
  name: string;
  description: string;
  archetype?: string;
  tags?: string[];
  inputs: BlueprintInput[];
  databases: BlueprintDatabase[];
  services: BlueprintService[];
  connections: BlueprintConnection[];
  postDeployNotes: string[];
}

export interface BlueprintIssue { path: string; message: string }

export interface PlannedResource extends Omit<BlueprintService, "source" | "env"> {
  kind: BlueprintDatabase["kind"] | "application" | "compose";
  source?: BlueprintSource;
  serviceName?: string;
  dockerImage?: string;
  databaseName?: string | null;
  databaseUser?: string | null;
  position: Position;
  domains: BlueprintDomain[];
  env: { key: string; value: string; secret: boolean }[];
}
export interface BlueprintStep {
  action: "create" | "configure" | "volume" | "env" | "domain" | "layout" | "deploy";
  resourceId?: string;
  index?: number;
  label: string;
}

export interface BlueprintPlan {
  resources: PlannedResource[];
  generatedSecrets: { resourceId: string; key: string; bytes: number; preview: string }[];
  steps: BlueprintStep[];
  connections: BlueprintConnection[];
  positions: Record<string, Position>;
  missingInputs: string[];
  warnings: string[];
  readyToDeploy: boolean;
  postDeployNotes: string[];
}
export interface BlueprintPreview { blueprint: Blueprint; yaml: string; plan: BlueprintPlan }
export interface StepResult extends BlueprintStep {
  status: "running" | "success" | "failed";
  error?: string;
}
export interface ApplyResult {
  ok: boolean;
  steps: StepResult[];
  created: { resourceId: string; id: string; kind: PlannedResource["kind"] }[];
  positions: Record<string, Position>;
  error?: string;
  rollback?: string[];
  postDeployNotes: string[];
}
export type BlueprintEvent = { type: "step"; step: StepResult } | { type: "done"; result: ApplyResult };
