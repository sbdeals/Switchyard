import { beforeEach, describe, expect, it, vi } from "vitest";
import { sender } from "./send-files";

const page = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
vi.stubGlobal("window", page);
const file = (name: string) => new File(["12345"], name);
const states = (one: { now(): readonly { file: File; state: string }[] }) => one.now().map(({ file: { name }, state }) => `${name} ${state}`);
/** Each one waits until the test lets it go. */
function byHand() {
  const going = new Map<string, { done(): void; fail(why: string): void; signal: AbortSignal }>();
  const files = sender<string>((one, signal, progress) => new Promise((resolve, reject) => {
    progress(2);
    signal.addEventListener("abort", () => reject(new Error("stopped")));
    going.set(one.name, { done: () => resolve(`${one.name} is in`), fail: (why) => reject(new Error(why)), signal });
  }));
  return { files, going, settle: () => new Promise((resolve) => setTimeout(resolve, 0)) };
}

beforeEach(() => vi.clearAllMocks());

describe("sending files", () => {
  it("sends one after the other, and goes on after one that failed", async () => {
    const { files, going, settle } = byHand();
    const told = vi.fn();
    files.subscribe(told);
    files.add([file("a"), file("b")]);
    files.add([file("c")]);
    expect(states(files)).toEqual(["a going", "b waiting", "c waiting"]);
    expect(files.now()[0].at).toBe(2);
    going.get("a")!.fail("The disk is full.");
    await settle();
    expect(states(files)).toEqual(["a failed", "b going", "c waiting"]);
    expect(files.now()[0].problem).toBe("The disk is full.");
    going.get("b")!.done();
    await settle();
    going.get("c")!.done();
    await settle();
    expect(states(files)).toEqual(["a failed", "b done", "c done"]);
    expect(files.now()[1]).toMatchObject({ at: 5, result: "b is in" });
    expect(told).toHaveBeenCalled();
  });

  it("tries a failed one again, and stops one that is taken out of the list", async () => {
    const { files, going, settle } = byHand();
    files.add([file("a"), file("b"), file("c")]);
    going.get("a")!.fail("no");
    await settle();
    files.again(files.now()[0].id);
    expect(states(files)).toEqual(["a waiting", "b going", "c waiting"]);
    const { signal } = going.get("b")!;
    files.forget(files.now()[1].id, files.now()[2].id);
    expect(signal.aborted).toBe(true);
    await settle();
    expect(states(files)).toEqual(["a going"]);
    expect(going.has("c")).toBe(false);
  });

  it("lets the browser ask before the page is closed, but only while something is on its way", async () => {
    const { files, going, settle } = byHand();
    files.add([file("a")]);
    const ask = page.addEventListener.mock.calls[0];
    expect(ask[0]).toBe("beforeunload");
    going.get("a")!.done();
    await settle();
    expect(page.removeEventListener).toHaveBeenLastCalledWith("beforeunload", ask[1]);
  });
});
