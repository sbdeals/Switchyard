import { beforeEach, expect, it, vi } from "vitest";
import { goesWith, whatGoes } from "./what-goes";

const look = vi.hoisted(() => vi.fn());
vi.mock("@/agent/lib/client-actions", () => ({ whatGetsLostAction: look }));
beforeEach(() => { look.mockReset(); });

it("tells what goes with each app, and leaves out those that lose nothing", async () => {
  look.mockResolvedValue({ ok: true, loses: { bakery: "What it has saved in /srv/orders" } });
  const goes = await whatGoes(["bakery", "guestbook"]);
  expect(look).toHaveBeenCalledExactlyOnceWith(["bakery", "guestbook"], "remove");
  expect(goes).toEqual({ bakery: "What it has saved in /srv/orders" });
  expect(goesWith("bakery", goes.bakery)).toBe("What “bakery” has saved in /srv/orders");
});

it("never shows as nothing what it couldn't find out", async () => {
  look.mockResolvedValueOnce({ ok: false, error: "Docker doesn't answer" }).mockRejectedValueOnce(new Error("gone"));
  for (let i = 0; i < 2; i++) expect(await whatGoes(["bakery"])).toEqual({ bakery: "Whatever it has saved outside of its storage" });
  expect(goesWith("bakery", "Whatever it has saved outside of its storage")).toBe("Whatever “bakery” has saved outside of its storage");
});

it("doesn't ask for an empty project", async () => {
  expect(await whatGoes([])).toEqual({});
  expect(look).not.toHaveBeenCalled();
});
