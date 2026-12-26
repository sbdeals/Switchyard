// Client-safe catalog. Deployments resolve the ID again on the server and
// generate values there, never while browsing or rendering a preview.
import { automationTemplates } from "./templates/automation";
import { homeAndAiTemplates } from "./templates/home-ai";
import { teamHub } from "./templates/team";
import type { CuratedTemplate, TemplateCategory } from "./templates/types";
import { webTemplates } from "./templates/web";

export { TEMPLATE_CATEGORIES } from "./templates/types";
export type { CuratedTemplate, TemplateCategory, TemplateEnv, TemplateService } from "./templates/types";

export const CURATED_TEMPLATES: readonly CuratedTemplate[] = [
  ...automationTemplates, teamHub, ...homeAndAiTemplates, ...webTemplates,
];

export function filterCuratedTemplates(query: string, category: TemplateCategory | "all" = "all"): CuratedTemplate[] {
  const terms = query.trim().toLowerCase().split(/\s+/);
  return CURATED_TEMPLATES.filter((template) => {
    if (category !== "all" && template.category !== category) return false;
    const text = [
      template.name, template.description, template.useCase, ...template.tags,
      ...template.services.flatMap(({ name, displayName, role }) => [name, displayName, role]),
    ].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
