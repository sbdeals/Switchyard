/** Against a real Docker, with a real model from the internet. Only with SWITCHYARD_LIVE_MODELS=1. */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { boxState, runInBox } from "../containers";
import { bringEngine, dropPieces, ENGINE, endedForMemory, engineAddress, engineUse, freeInStore, removeKeeper, restEngine, withKeeper } from "./box";
import { CONTEXT, MODELS, needsOf } from "./catalog";
import { getModel, listHere, loadedNow, loadModel, makeModel, versionOf } from "./ollama";

const small = MODELS.find(({ id }) => id === "lfm3:1.7b")!;
const OURS = "switchyard/lfm3-1.7b";

describe.runIf(process.env.SWITCHYARD_LIVE_MODELS === "1")("our own engine", () => {
  it("gets a model with one container and runs it in another one that can't change anything", async () => {
    await removeKeeper();
    const seen: number[] = [];
    const order: string[] = [];
    await Promise.all([
      withKeeper(async (keeper) => {
        order.push("first");
        expect(await freeInStore()).toBeGreaterThan(1e9);
        await getModel(keeper, small.id, small.bytes, { onProgress: (bytes) => seen.push(bytes) });
        await makeModel(keeper, OURS, small.id, { num_ctx: CONTEXT, num_batch: 256, temperature: 0 });
        await dropPieces();
        order.push("first is done");
      }),
      withKeeper(async (keeper) => { order.push("second"); expect((await listHere(keeper)).map(({ id }) => id)).toContain(OURS); }, { onWait: () => order.push("second waits") }),
    ]);
    expect(order).toEqual(["second waits", "first", "first is done", "second"]);
    expect(seen.at(-1)).toBe(small.bytes);
    expect(await boxState("switchyard-models-download")).toBeNull();

    const engine = await bringEngine(needsOf(small));
    expect(await engineAddress()).toBe(engine);
    expect(await versionOf(engine)).toMatch(/^0\.40\./);
    expect((await listHere(engine)).map(({ id }) => id)).toEqual(expect.arrayContaining([OURS, small.id]));
    await loadModel(engine, OURS);
    expect((await loadedNow(engine))[0]).toMatchObject({ id: OURS, contextLength: CONTEXT });
    expect(await engineUse()).toBeGreaterThan(500e6);
    expect(await endedForMemory()).toBe(false);
    // Something else in there takes all of the memory. The system ends the biggest one.
    await runInBox(ENGINE, ["sh", "-c", "head -c 3000m /dev/zero | tail > /dev/null"]);
    expect(await endedForMemory()).toBe(true);
    expect((await runInBox(ENGINE, ["touch", "/store/models/x"])).code).not.toBe(0);
    expect((await runInBox(ENGINE, ["id", "-u"])).out.trim()).toBe("10001");
    await expect(makeModel(engine, "switchyard/other", small.id, {})).rejects.toThrow();
    await restEngine();
    expect(await engineAddress()).toBeNull();
  }, 900_000);
});
