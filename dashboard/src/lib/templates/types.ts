export const TEMPLATE_CATEGORIES = [
  { id: "smb-ops", label: "SMB & Ops" },
  { id: "accounting-docs", label: "Accounting & Docs" },
  { id: "ai-agents", label: "AI & Agents" },
  { id: "home-personal", label: "Home & Personal" },
  { id: "web-saas", label: "Web & SaaS" },
] as const;

export type TemplateCategory = typeof TEMPLATE_CATEGORIES[number]["id"];
export type SecretGenerator = "hex32" | "hex64" | "base64_32" | "alnum24" | "alnum32";

export interface TemplateEnv {
  key: string;
  label: string;
  description: string;
  required?: boolean;
  generator?: SecretGenerator;
  defaultValue?: string;
  secret?: boolean;
}

export interface TemplateService {
  /** Compose service key, also the hostname on the stack network. */
  name: string;
  displayName?: string;
  role: string;
  image: string;
  port?: number;
  isDatabase?: boolean;
}

export interface CuratedTemplate {
  id: string;
  name: string;
  category: TemplateCategory;
  useCase: string;
  description: string;
  tags: string[];
  services: TemplateService[];
  composeFile: string;
  envSpec: TemplateEnv[];
  setupChecklist: string[];
  workflow?: { filename: string; json: string };
  primaryService?: { serviceName: string; port: number };
}
