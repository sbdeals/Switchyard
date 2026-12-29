import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { tell, isAnswering } = vi.hoisted(() => ({ tell: vi.fn<typeof import("./engine").tell>(), isAnswering: vi.fn<typeof import("./engine").isAnswering>() }));
vi.mock("./engine", () => ({ tell, isAnswering }));

import { finishActivity, listActivity } from "../core/activity";
import { run } from "../core/db";
import { changeSettings } from "../core/settings";
import { deleteConversation, listConversations, listMessages, startAnswer } from "./conversations";
import { addFile } from "./added";
import { addSchedule, listSchedules, reckonAgain, removeSchedule, runDue, runSchedule, startSchedules, switchSchedule } from "./schedules";
import { assistantTools } from "./tools";
import { nextTime } from "./when";

const HOUR = 3_600_000;
const daily = { title: "Morning check", prompt: "Look whether every app is fine.", rule: { every: "day", at: "08:00" } } as const;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-26T10:00:00Z"), toFake: ["Date"] });
  for (const table of ["schedules", "messages", "conversations", "activity"]) run(`DELETE FROM ${table}`);
  tell.mockReset().mockResolvedValue(true);
  isAnswering.mockReset().mockReturnValue(false);
  changeSettings("assistant", { on: true, timezone: "Europe/Berlin" });
});
afterEach(() => { vi.useRealTimers(); });

describe("a task", () => {
  it("runs when it is time, not before, and then waits for the next time", async () => {
    addSchedule(daily);
    await runDue(Date.parse("2026-12-27T06:59:00Z"));
    expect(tell).not.toHaveBeenCalled();
    await runDue(Date.parse("2026-12-27T07:00:10Z"));
    expect(tell).toHaveBeenCalledOnce();
    expect(tell.mock.calls[0][1]).toContain(daily.prompt);
    expect(listSchedules()[0]).toMatchObject({ rule: daily.rule, on: true, nextAt: Date.parse("2026-12-28T07:00:00Z") });
    await runDue(Date.parse("2026-12-27T07:00:25Z"));
    expect(tell).toHaveBeenCalledOnce();
  });

  it("keeps one conversation, but begins each time afresh", async () => {
    const { id } = addSchedule(daily);
    await runSchedule(id);
    await runSchedule(id);
    const [conversation, ...others] = listConversations();
    expect([conversation, others]).toMatchObject([{ title: "Morning check", source: "schedule" }, []]);
    expect(listMessages(conversation.id).map(({ role, content }) => [role, content])).toEqual(Array(2).fill(["event", `Every day at 8:00 AM: ${daily.prompt}`]));
    // The engine leaves what was there, and judges by the owner's own words what may be done.
    for (const [conversationId, , { task } = {}] of tell.mock.calls) expect([conversationId, task]).toEqual([conversation.id, { words: daily.prompt, entry: expect.any(String) }]);
  });

  it("is made up for when the computer was off, but not when that was long ago", async () => {
    const { nextAt } = addSchedule(daily);
    await runDue(nextAt! + 2 * HOUR);
    expect(tell).toHaveBeenCalledTimes(1);
    await runDue(nextAt! + 5 * 24 * HOUR + 13 * HOUR);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(listSchedules()[0].nextAt).toBe(nextAt! + 6 * 24 * HOUR);
  });

  const once = { title: "New Year", prompt: "Say happy new year.", rule: { every: "once", at: "18:00", on: "2026-12-31" } } as const;

  it("that happens once is done once, up to a day late, and then says when it was planned for", async () => {
    addSchedule(once);
    changeSettings("assistant", { on: false });
    await runDue(Date.parse("2026-12-31T17:00:10Z"));
    expect(tell).not.toHaveBeenCalled();
    vi.setSystemTime(Date.parse("2027-01-01T16:00:00Z"));
    changeSettings("assistant", { on: true });
    reckonAgain();
    await runDue();
    await runDue();
    expect(tell).toHaveBeenCalledOnce();
    expect(tell.mock.calls[0][1]).toContain("It was planned for December 31, 2026, 6:00 PM, and is late.");
    const [{ on, nextAt, conversationId }] = listSchedules();
    expect([on, nextAt]).toEqual([false, null]);
    expect(listMessages(conversationId!)).toMatchObject([{ role: "event", content: "Planned for December 31, 2026, 6:00 PM, done late: Say happy new year." }]);
  });

  it("that happens once and is later than a day is noted as missed", async () => {
    addSchedule(once);
    vi.setSystemTime(Date.parse("2027-01-01T17:00:00Z"));
    await runDue();
    await runDue();
    expect(tell).not.toHaveBeenCalled();
    const [{ on, nextAt, lastOk, conversationId }] = listSchedules();
    expect([on, nextAt, lastOk]).toEqual([false, null, false]);
    const problem = "The assistant wasn't there then, and now it is more than a day late. Ask for it again if you still want it.";
    expect(listMessages(conversationId!)).toMatchObject([{ content: "Planned for December 31, 2026, 6:00 PM: Say happy new year." }, { status: "failed", problem }]);
    expect(listActivity()).toMatchObject([{ title: "Planned task “New Year”", result: "failed", error: problem }]);
  });

  it("doesn't start while its last run is still going on", async () => {
    const { id, nextAt } = addSchedule(daily);
    // Two clicks at once, too.
    const [first, second] = await Promise.allSettled([runSchedule(id), runSchedule(id)]);
    expect([first.status, second]).toMatchObject(["fulfilled", { reason: { status: 409, message: "It is still busy in the conversation of this task. Try again when that is done." } }]);
    const [{ id: conversationId }] = listConversations();
    isAnswering.mockImplementation((which) => which === conversationId);
    await runDue(nextAt! + 1);
    await expect(runSchedule(id)).rejects.toThrow("still busy");
    expect(tell).toHaveBeenCalledOnce();
    isAnswering.mockReturnValue(false);
    await runDue(nextAt! + HOUR);
    expect(tell).toHaveBeenCalledTimes(2);
    expect(listSchedules()[0].nextAt).toBe(nextAt! + 24 * HOUR);
  });

  it("that nobody can do is noted as failed, with the reason", async () => {
    const { nextAt, id } = addSchedule(daily);
    await runSchedule(id);
    startAnswer(listConversations()[0].id).finish("done");
    finishActivity(listActivity()[0].id, { result: "done" });
    vi.setSystemTime(nextAt! + 1);
    tell.mockResolvedValue(false);
    await runDue();
    const [{ lastAt, lastOk, conversationId }] = listSchedules();
    expect([lastAt, lastOk]).toEqual([nextAt! + 1, false]);
    const problem = "Nothing can answer yet. No brain is chosen yet. Choose one under Brain.";
    expect(listMessages(conversationId!).at(-1)).toMatchObject({ status: "failed", problem });
    expect(listActivity()).toMatchObject([{ result: "failed", error: problem }, { result: "done" }]);
  });

  it("knows nothing of its last time when its conversation was deleted", async () => {
    const { id } = addSchedule(daily);
    await runSchedule(id);
    deleteConversation(listConversations()[0].id);
    expect(listSchedules()[0]).toMatchObject({ lastAt: null, lastOk: null, conversationId: null });
  });

  it("waits while the assistant or the task is switched off", async () => {
    const { id, nextAt } = addSchedule(daily);
    changeSettings("assistant", { on: false });
    await runDue(nextAt! + 1);
    changeSettings("assistant", { on: true });
    switchSchedule(id, false);
    await runDue(nextAt! + 1);
    expect(tell).not.toHaveBeenCalled();
    expect(listSchedules()[0]).toMatchObject({ on: false, nextAt: null });
  });

  it("says whether the last time worked", async () => {
    const { id } = addSchedule(daily);
    expect(listSchedules()[0].lastOk).toBeNull();
    await runSchedule(id);
    const answer = startAnswer(listConversations()[0].id);
    expect(listSchedules()[0].lastOk).toBeNull();
    answer.finish("failed", "The brain doesn't answer.");
    expect(listSchedules()[0].lastOk).toBe(false);
    // What the owner asks there afterwards is another matter.
    vi.setSystemTime(Date.now() + 1);
    startAnswer(listConversations()[0].id).finish("done");
    expect(listSchedules()[0].lastOk).toBe(false);
    // Switchyard was killed before it could say anything of the next one.
    vi.setSystemTime(Date.now() + 1);
    await runSchedule(id);
    expect(listSchedules()[0].lastOk).toBe(false);
  });

  it("moves with the owner's clock", () => {
    addSchedule(daily);
    changeSettings("assistant", { timezone: "America/New_York" });
    reckonAgain();
    expect(listSchedules()[0].nextAt).toBe(Date.parse("2026-12-26T13:00:00Z"));
  });

  it("goes by the clock that the assistant itself has in mind, also when the nightly copies have another one", async () => {
    changeSettings("assistant", { timezone: "" });
    changeSettings("backup", { timezone: "Asia/Tokyo" });
    addSchedule(daily);
    changeSettings("backup", { timezone: "" });
    expect(listSchedules()[0].nextAt).toBe(nextTime(daily.rule, Intl.DateTimeFormat().resolvedOptions().timeZone, Date.now()));
  });

  it("can be refused with a reason", () => {
    expect(() => addSchedule({ ...daily, rule: { every: "week", at: "08:00" } })).toThrow(/monday/);
    expect(() => addSchedule({ ...daily, rule: { every: "once", at: "08:00", on: "2020-01-01" } })).toThrow(/over/);
    expect(() => removeSchedule("nothing")).toThrow(/isn't in the list/);
  });
});

it("the same clock takes away the files that were added two weeks ago, also while the assistant is off", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "clock-"));
  vi.stubEnv("SWITCHYARD_DATA_DIR", data);
  changeSettings("assistant", { on: false });
  const old = path.join(data, "added", "payslip.pdf");
  await addFile("payslip.pdf", Buffer.from("secret"));
  await utimes(old, new Date(), new Date(Date.now() - 14 * 24 * HOUR - 1));
  const timers = globalThis as typeof globalThis & {
    __switchyardSchedules?: NodeJS.Timeout; __switchyardAssistantSchedules?: NodeJS.Timeout;
  };
  const platformTick = vi.fn();
  const platform = timers.__switchyardSchedules = setInterval(platformTick, 10);
  try {
    startSchedules();
    await vi.waitFor(async () => {
      expect(await readdir(path.join(data, "added"))).toEqual([]);
      expect(platformTick).toHaveBeenCalled();
    });
    expect(timers.__switchyardSchedules).toBe(platform);
    expect(timers.__switchyardAssistantSchedules).toBeDefined();
  } finally {
    clearInterval(platform);
    clearInterval(timers.__switchyardAssistantSchedules);
    delete timers.__switchyardSchedules;
    delete timers.__switchyardAssistantSchedules;
    vi.unstubAllEnvs();
    await rm(data, { recursive: true });
  }
});

describe("the assistant's own way to it", () => {
  const context = { actor: { kind: "assistant", name: "Friday" }, signal: AbortSignal.timeout(5_000), note() {}, later() {}, fields: {} } as const;
  const use = (name: string, input: Record<string, unknown>) => assistantTools.find((tool) => tool.name === name)!.run(input, context);

  it("sets one up, sees it, and removes it by its name", async () => {
    expect((await use("plan_task", { title: "Water", task: "Remind me to water the plants.", every: "week", at: "09:00", on: "monday" })).text).toMatch(/^DONE\. Water .*Every Monday at 9:00 AM/);
    // On its own clock, not on the one of the backups.
    changeSettings("backup", { timezone: "America/New_York" });
    expect((await use("planned_tasks", {})).text).toMatch(/^Water \(\S+\): Every Monday at 9:00 AM\. Enabled\. First run scheduled for December 28, 9:00 AM \(Europe\/Berlin\)\.$/);
    expect((await use("cancel_task", { task: "water" })).text).toBe('DONE. Removed "Water".');
    expect((await use("planned_tasks", {})).text).toBe("There are none.");
    await expect(use("cancel_task", { task: "water" })).rejects.toThrow(/There are none/);
  });

  it("confirms a one-time schedule before it runs and reports when it is switched off", async () => {
    const made = await use("plan_task", { title: "Check", task: "Report the weather.", every: "once", on: "2035-06-23", at: "11:20" });
    const [schedule] = listSchedules();
    expect(schedule).toMatchObject({ on: true, nextAt: Date.parse("2035-06-23T09:20:00Z"), lastAt: null });
    const task = `Check (${schedule.id}): Once, on June 23, 2035 at 11:20 AM.`;
    const enabled = `${task} Enabled. First run scheduled for June 23, 2035, 11:20 AM (Europe/Berlin).`;
    expect(made.text).toBe(`DONE. ${enabled}`);
    expect((await use("planned_tasks", {})).text).toBe(enabled);
    switchSchedule(schedule.id, false);
    expect((await use("planned_tasks", {})).text).toBe(`${task} Switched off.`);
    expect(tell).not.toHaveBeenCalled();
  });

  it("labels a subsequent run after a recurring task has started", async () => {
    const task = addSchedule(daily);
    vi.setSystemTime(task.nextAt!);
    await runDue();
    expect((await use("planned_tasks", {})).text).toContain("Enabled. Next run scheduled for December 28, 8:00 AM (Europe/Berlin).");
  });
});
