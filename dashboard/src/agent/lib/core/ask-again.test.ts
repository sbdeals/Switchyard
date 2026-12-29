import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ASK_AGAIN_MS, askAgain } from "./ask-again";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const rounds = (count: number) => vi.advanceTimersByTimeAsync(count * ASK_AGAIN_MS + 1);

it("lets go of somebody who signed out or lost the right to look", async () => {
  for (const status of [401, 403]) {
    const answers: unknown[] = [{ id: "sam" }, { id: "sam" }, new Response(null, { status })];
    const ask = vi.fn(async () => answers.shift());
    const letGo = vi.fn();
    askAgain(ask, letGo);
    await rounds(2);
    expect(letGo).not.toHaveBeenCalled();
    await rounds(1);
    expect(letGo).toHaveBeenCalledOnce();
    await rounds(5);
    expect(ask).toHaveBeenCalledTimes(3);
  }
});

it("goes on while Dokploy doesn't answer: that says nothing about the person", async () => {
  const letGo = vi.fn();
  let turn = 0;
  const stop = askAgain(async () => { if (turn++ % 2) throw new Error("no answer"); return new Response(null, { status: 503 }); }, letGo);
  await rounds(6);
  expect(turn).toBe(6);
  expect(letGo).not.toHaveBeenCalled();
  stop();
  await rounds(3);
  expect(turn).toBe(6);
});

it("a question that is still out when the page has gone changes nothing", async () => {
  let reply = (value: unknown) => void value;
  const letGo = vi.fn();
  const stop = askAgain(() => new Promise((done) => { reply = done; }), letGo);
  await rounds(1);
  stop();
  reply(new Response(null, { status: 403 }));
  await rounds(2);
  expect(letGo).not.toHaveBeenCalled();
});
