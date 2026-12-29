import type { AssistantChoices } from "@/agent/lib/assistant/types";

/** Which projects are open for the assistant, in a sentence. */
export function projectsLine(open: AssistantChoices["settings"]["projects"], projects: AssistantChoices["projects"]): string {
  if (open === "all") return projects.length ? "It may work in all of them, in new ones as well." : "There are none yet. It may work in all that you make.";
  if (!projects.length) return "There are none yet.";
  const names = projects.filter(({ id }) => open.includes(id)).map(({ name }) => name);
  if (!names.length) return "It may work in none of them, and sees no app.";
  return `It may work in ${new Intl.ListFormat("en-US").format(names)}. ${names.length < projects.length ? "The others don't exist for it." : "New ones stay closed."}`;
}
