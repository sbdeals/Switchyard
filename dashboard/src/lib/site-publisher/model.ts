/** Browser-safe inputs and summaries. Source URLs, credentials and rollback handles stay on the server. */
export const presets = {
  nextjs: { label: "Next.js", build: "npm run build", output: ".next" },
  vite: { label: "Vite", build: "npm run build", output: "dist" },
  astro: { label: "Astro", build: "npm run build", output: "dist" },
  static: { label: "Static HTML", build: "No build needed", output: "public" },
} as const;
export type Framework = keyof typeof presets;
export const staticOutputs = ["public", "dist", "build", "out", "site", "www"] as const;

/** Inspect only project filenames and dependency names. Never evaluate a manifest. */
export function detectFramework(files: readonly string[], dependencies: readonly string[] = []): Framework | null {
  const names = new Set(dependencies);
  const config = (tool: string) => files.some(file => file.startsWith(tool + ".config."));
  if (names.has("next") || config("next")) return "nextjs";
  if (names.has("astro") || config("astro")) return "astro";
  if (names.has("vite") || config("vite")) return "vite";
  return files.includes("index.html") || files.includes("public/index.html") ? "static" : null;
}

export type RedirectRule = "none" | "apex" | "www";
export type PublisherCommand = { appId: string } & (
  | { action: "publish"; framework: Framework; output: string }
  | { action: "check"; domainId: string; redirect: RedirectRule }
  | { action: "probe"; domainId: string; threshold: number }
  | { action: "preview"; domainId: string; minutes: number }
  | { action: "rollback"; releaseId: string }
);
export type DomainChecklist = {
  checkedAt: number;
  dns: { a: boolean; aaaa: boolean; cname: boolean; matchesServer: boolean | null };
  certificate: "disabled" | "pending" | "issued" | "failed";
  hstsReady: boolean;
  hstsEnabled: boolean;
  redirect: RedirectRule;
  redirectFrom: string | null;
  redirectTo: string | null;
  redirectReady: boolean;
};
export type ProbeSample = { at: number; ok: boolean; status: number | null; latencyMs: number };
export type Monitor = { threshold: number; failures: number; down: boolean; history: ProbeSample[] };
export type PublisherDomain = {
  id: string;
  url: string;
  checklist?: DomainChecklist;
  monitor: Monitor;
};
export type Release = Readonly<{
  id: string;
  createdAt: string;
  commit: string | null;
  current: boolean;
  restorable: boolean;
  diff: string;
}>;
export type PublisherApp = {
  id: string;
  projectId?: string;
  name: string;
  canPublish: boolean;
  busy: boolean;
  suggestedFramework: Framework | null;
  domains: PublisherDomain[];
  releases: Release[];
};
export type PublisherView = {
  apps: PublisherApp[];
  preview?: { url: string; expiresAt: number };
};
