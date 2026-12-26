export const providers = ["railway", "render", "vercel", "heroku", "compose"] as const;
export type Provider = (typeof providers)[number];
export const MAX_IMPORT_BYTES = 64 * 1024;

export interface MigrationInput {
  content: string;
  filename?: string;
  provider?: Provider;
}

export interface ServiceMapping {
  name: string;
  role: "web" | "worker" | "cron" | "database" | "static" | "private";
  builder: "dockerfile" | "image" | "buildpack" | "nixpacks" | "railpack" | "static" | "managed";
  dockerfile: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  ports: number[];
  healthcheck: string | null;
  schedule: string | null;
  replicas: number;
}

export interface EnvironmentShape {
  service: string;
  name: string;
  required: boolean;
  secret: boolean;
  reference: string | null;
}

export interface VolumeMapping {
  service: string;
  name: string | null;
  mountPath: string | null;
  kind: "named" | "bind" | "anonymous" | "managed";
  sizeGB: number | null;
}

/** Deliberately no source, credentials, literal env values, or executable scripts. */
export interface MigrationPlan {
  version: 1;
  provider: Provider;
  services: ServiceMapping[];
  environment: EnvironmentShape[];
  volumes: VolumeMapping[];
  warnings: string[];
}
