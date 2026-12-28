import { expect, it } from "vitest";
import type { Job } from "@/agent/lib/core/types";
import { lastOfEach } from "./jobs";

const job = (id: string, startedAt: number, change: Partial<Job> = {}): Job =>
  ({ id, kind: "backup", subject: "everything", title: "Making a copy", state: "running", progress: null, note: "", startedAt, finishedAt: null, ...change });

it("shows only the last job of each subject, with the latest news of it", () => {
  const failed = job("a", 1, { state: "failed", finishedAt: 2 });
  const done = job("b", 3, { state: "done", finishedAt: 4 });
  const other = job("c", 2, { kind: "restore", subject: "shop" });
  expect(lastOfEach([done, failed, job("b", 3), other])).toEqual([done, other]);
  expect(lastOfEach([])).toEqual([]);
});
