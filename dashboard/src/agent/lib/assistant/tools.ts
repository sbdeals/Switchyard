/** What an assistant can do about the assistant itself: remember to do something later, or regularly. */
import "server-only";
import { moment } from "../backup/words";
import { Refusal } from "../core/route";
import { tool } from "../gateway/registry";
import type { Tool } from "../gateway/types";
import { addSchedule, listSchedules, ownerZone, removeSchedule } from "./schedules";
import type { Schedule } from "./types";
import { DAYS, EVERY, ruleProblem, ruleWords, type Rule } from "./when";

interface PlanTask extends Rule { title: string; task: string }

function about({ id, title, rule, on, nextAt, lastAt }: Schedule): string {
  const task = `${title} (${id}): ${ruleWords(rule)}.`;
  if (!on || nextAt === null) return `${task} Switched off.`;
  const zone = ownerZone();
  return `${task} Enabled. ${lastAt === null ? "First" : "Next"} run scheduled for ${moment(nextAt, Date.now(), zone)} (${zone}).`;
}

const planTask = tool<PlanTask>({
  name: "plan_task", title: "Do something later or regularly", risk: "change", only: "assistant",
  description: "Plans a task that you will do by yourself later or regularly: tomorrow, every day, on Fridays.",
  input: {
    type: "object", required: ["title", "task", "every", "at"],
    properties: {
      title: { type: "string", description: "Short name", maxLength: 60 },
      task: { type: "string", description: "A complete instruction to yourself", maxLength: 2_000 },
      every: { type: "string", enum: EVERY, description: "workday is Monday to Friday" },
      at: { type: "string", description: "The time as HH:MM, 24 hours", maxLength: 5 },
      on: { type: "string", description: `week: ${DAYS[1]}. month: 1 to 31. once: the date, YYYY-MM-DD`, maxLength: 10 },
    },
  },
  doing: ({ title }) => `Setting up the task “${title}”`,
  async plan({ title, task, every, at, on }) {
    const rule = { every, at, on };
    const problem = ruleProblem(rule);
    if (problem) throw new Refusal(problem);
    return { title: `Set up the task “${title}”`, risk: "change", verb: "Set it up", lines: [ruleWords(rule), task] };
  },
  async run({ title, task, every, at, on }) {
    const schedule = addSchedule({ title, prompt: task, rule: { every, at, ...(on ? { on } : {}) } });
    return { ok: true, text: `DONE. ${about(schedule)}`, summary: `Set up “${schedule.title}”: ${ruleWords(schedule.rule)}` };
  },
});

const plannedTasks = tool<Record<string, never>>({
  name: "planned_tasks", title: "See what it does by itself", risk: "look", only: "assistant", advanced: true,
  description: "Lists the tasks that you do by yourself, with their times.",
  input: { type: "object", properties: {} },
  doing: () => "Looking at the planned tasks",
  async run() {
    const tasks = listSchedules();
    return { ok: true, text: tasks.map(about).join("\n") || "There are none.", summary: `Looked at ${tasks.length === 1 ? "the planned task" : `the ${tasks.length} planned tasks`}` };
  },
});

function findTask(words: string): Schedule {
  const tasks = listSchedules();
  const found = tasks.find(({ id }) => id === words) ?? tasks.filter(({ title }) => title.toLowerCase() === words.trim().toLowerCase())[0];
  if (!found) throw new Refusal(`There is no task "${words}". ${tasks.length ? `There are: ${tasks.map(({ title }) => title).join(", ")}.` : "There are none."}`);
  return found;
}

const cancelTask = tool<{ task: string }>({
  name: "cancel_task", title: "Stop doing something regularly", risk: "change", only: "assistant",
  description: "Removes one of the tasks that you do by yourself.",
  input: { type: "object", required: ["task"], properties: { task: { type: "string", description: "Its name or id", maxLength: 80 } } },
  doing: ({ task }) => `Removing the task “${task}”`,
  async plan({ task }) {
    const { title, rule } = findTask(task);
    return { title: `Remove the task “${title}”`, risk: "change", verb: "Remove it", lines: [`It is no longer done: ${ruleWords(rule)}`] };
  },
  async run({ task }) {
    const { title } = removeSchedule(findTask(task).id);
    return { ok: true, text: `DONE. Removed "${title}".`, summary: `Removed the task “${title}”` };
  },
});

export const assistantTools: readonly Tool[] = [planTask, plannedTasks, cancelTask];
