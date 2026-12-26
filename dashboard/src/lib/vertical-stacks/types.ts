export type StackCategory = "Business" | "Regulated" | "Home";

export interface StackVariable {
  name: string;
  label: string;
  description: string;
  required: boolean;
  secret: boolean;
  pattern: string;
  default?: string;
}

export interface StackService {
  name: string;
  image: string;
  description: string;
  /** Port on the container's private network, never a published web port. */
  port?: number;
}

export interface VerticalStack {
  id: string;
  name: string;
  category: StackCategory;
  summary: string;
  hardLocalAiOnly: boolean;
  privacy: { egress: string; ai: "none" | "local" };
  env: StackVariable[];
  services: StackService[];
  guide: string[];
}

/** Trusted runtime declarations stay separate from editable configuration. */
export interface Service extends StackService {
  environment?: Record<string, string>;
  volumes?: string[];
  dependsOn?: string[];
  internet?: boolean;
  healthcheck?: string[];
}

export interface Definition extends VerticalStack {
  inbox?: { tasks: string[]; dueHours: number };
  services: Service[];
}

export interface StackBlueprint {
  workflow?: string;
  compose: string;
  /** Public settings only. Secret values never enter the preview process. */
  environment: Record<string, string>;
}
