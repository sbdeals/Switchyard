import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PIECE } from "@/agent/lib/kits/catalogue";
import { sendFilm } from "./send-film";

const film = (size: number) => new File([new Uint8Array(size)], "The Paper Boat (2026).mp4");
const never = new AbortController().signal;
/** What came in: where, and how much. */
let asked: string[];
/** How much of the film is there already. */
let there: number;
let answer: (at: number, bytes: number, size: number) => Response | Promise<Response>;
const json = (body: object, status = 200) => Response.json(body, { status });

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  there = 0;
  answer = (at, bytes, size) => { if (at === there) there += bytes; return json({ at: there, done: there === size }); };
  vi.stubGlobal("fetch", async (path: string, { body }: { body: Blob }) => {
    const wants = new URL(path, "http://x").searchParams;
    asked.push(`${wants.get("at")}+${body.size}`);
    return answer(Number(wants.get("at")), body.size, Number(wants.get("size")));
  });
});
afterEach(() => vi.useRealTimers());

describe("bringing a film here", () => {
  it("sends it in pieces, and says how far it is", async () => {
    const progress = vi.fn();
    await sendFilm(film(2 * PIECE + 10), never, progress);
    expect(asked).toEqual(["0+0", `0+${PIECE}`, `${PIECE}+${PIECE}`, `${2 * PIECE}+10`]);
    expect(progress.mock.calls.flat()).toEqual([0, PIECE, 2 * PIECE]);
  });

  it("goes on with what is there from the last time, and sends nothing when all of it is", async () => {
    there = PIECE;
    await sendFilm(film(PIECE + 5), never, () => {});
    expect(asked).toEqual(["0+0", `${PIECE}+5`]);
    asked = [];
    await sendFilm(film(PIECE + 5), never, () => {});
    expect(asked).toEqual(["0+0"]);
  });

  it("waits when nobody answers, and goes on", async () => {
    const usual = answer;
    let broken = 3;
    answer = (at, bytes, size) => { if (bytes && broken-- > 0) throw new TypeError("Failed to fetch"); return usual(at, bytes, size); };
    const sent = sendFilm(film(20), never, () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    await sent;
    expect(asked).toEqual(["0+0", "0+20", "0+20", "0+20", "0+20"]);
  });

  it("doesn't try again what was refused, and doesn't go around in circles", async () => {
    answer = () => json({ error: "The disk is full." }, 400);
    await expect(sendFilm(film(20), never, () => {})).rejects.toThrow("The disk is full.");
    expect(asked).toHaveLength(1);
    answer = () => json({ at: 0, done: false });
    await expect(sendFilm(film(20), never, () => {})).rejects.toThrow("didn't arrive");
    expect(asked.length).toBeLessThan(12);
  });

  it("stops at once when it is stopped", async () => {
    const stop = new AbortController();
    answer = () => { throw new TypeError("Failed to fetch"); };
    const sent = expect(sendFilm(film(20), stop.signal, () => {})).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10);
    stop.abort();
    await sent;
    expect(asked).toHaveLength(1);
  });
});
