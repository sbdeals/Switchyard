import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { listActivity } from "../core/activity";
import { closeDb } from "../core/db";
import { accountsOf } from "./accounts";
import { changePart, ownSecret } from "./state";

const sam = { kind: "owner", name: "Sam" } as const;
beforeEach(() => { closeDb(); vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret"); });

it("shows the passwords to the owner, and writes down that it did, without them", () => {
  expect(() => accountsOf("films", sam)).toThrow("no account for Jellyfin");
  changePart("films", { where: "here", state: "ready", ids: {}, composeId: "c1", appName: "a", domain: { host: "a.localhost", https: false, certificateType: "none" }, folders: [], screens: null });
  const [owner, family] = [ownSecret("films", "owner"), ownSecret("films", "family")];
  expect(accountsOf("films", sam).map(({ name, password }) => [name, password])).toEqual([["owner", owner], ["Family", family]]);
  const [entry] = listActivity({ limit: 5 });
  expect(entry).toMatchObject({ title: "Looked at the password for Jellyfin", actor: { name: "Sam" } });
  expect(JSON.stringify(entry)).not.toContain(owner);
  changePart("films", { where: "elsewhere" } as never);
  expect(() => accountsOf("films", sam)).toThrow("no account");
});
