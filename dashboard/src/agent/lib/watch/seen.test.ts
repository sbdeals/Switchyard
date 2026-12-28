import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { run } from "../core/db";
import { forget, seen, see } from "./seen";

beforeEach(() => { run("DELETE FROM settings"); });

it("remembers what once worked, also after a restart", () => {
  expect(seen("app_shop")).toEqual({});
  see("app_shop", { ran: true });
  see("app_shop", { page: { url: "http://shop.localhost", opened: 5 } });
  delete (globalThis as { __switchyardSeen?: unknown }).__switchyardSeen;
  expect(seen("app_shop")).toEqual({ ran: true, page: { url: "http://shop.localhost", opened: 5 } });
});

it("writes only when something is new", () => {
  see("app_shop", { ran: true });
  run("DELETE FROM settings");
  see("app_shop", { ran: true });
  delete (globalThis as { __switchyardSeen?: unknown }).__switchyardSeen;
  expect(seen("app_shop")).toEqual({});
});

it("forgets apps that are gone", () => {
  see("app_shop", { ran: true });
  see("app_blog", { ran: true });
  forget((id) => id === "app_shop");
  delete (globalThis as { __switchyardSeen?: unknown }).__switchyardSeen;
  expect(seen("app_shop")).toEqual({ ran: true });
  expect(seen("app_blog")).toEqual({});
});
