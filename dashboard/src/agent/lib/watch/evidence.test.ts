import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../docker-tasks", () => ({}));
vi.mock("../backup/words", () => ({}));
vi.mock("./docker", () => ({}));
vi.mock("../gateway/redact", () => ({}));

import { likelyReason } from "./evidence";

/** Word for word what Node 24 and its driver for Postgres print, without the first line. */
const CRASH = `
error: password authentication failed for user "bakery"
    at t._handleErrorWhileConnecting (/app/pg.cjs:14:9)
    at async ModuleJob.run (node:internal/modules/esm/module_job:343:25) {
  length: 102,
  severity: 'FATAL',
  code: '28P01',
  detail: undefined,
  hint: undefined,
  position: undefined,
  internalPosition: undefined,
  internalQuery: undefined,
  where: undefined,
  schema: undefined,
  table: undefined,
  column: undefined,
  dataType: undefined,
  constraint: undefined,
  file: 'auth.c',
  line: '331',
  routine: 'auth_failed'
}

Node.js v24.24.0`;

it("finds the reason although many lines come after it", () => {
  expect(likelyReason(CRASH)).toBe("its database doesn't accept the password it uses");
});

it("believes the newest line: what was wrong a while ago may be over", () => {
  expect(likelyReason(`connect ECONNREFUSED 10.0.1.4:5432, trying again\nconnected${CRASH}`)).toBe("its database doesn't accept the password it uses");
  expect(likelyReason(`${CRASH}\nError: ENOSPC: no space left on device, write`)).toBe("the disk is full");
  expect(likelyReason(`Error: ENOSPC: no space left on device, write\n${"all is well\n".repeat(40)}`)).toBeNull();
});

it("says nothing when it doesn't know", () => {
  expect(likelyReason("TypeError: Cannot read properties of null (reading 'toFixed')")).toBeNull();
  expect(likelyReason("")).toBeNull();
});
