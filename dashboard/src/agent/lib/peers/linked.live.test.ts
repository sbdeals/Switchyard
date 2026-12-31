/** Opt in only with two disposable invitations. Both workers are revoked at the end. */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { it, expect, vi } from "vitest";
import { changePeer, checkPeers, peers } from "./index";
import { choosePeer, setPrivate } from "../models/choose";
import { activePeerId } from "../models/brain";
import { pairedModel } from "../models/peer";
import { say } from "../models/say";
import { think } from "../models/proxy";
import { closeDb } from "../core/db";

vi.mock("server-only", () => ({}));
vi.mock("../assistant/change", () => ({ settle: async () => {} }));
vi.mock("../models/local", () => ({ follow: async () => {} }));

const invites = process.env.SWITCHYARD_TEST_PEERS?.split(",");
it.skipIf(invites?.length !== 2 || process.env.SWITCHYARD_DB !== ":memory:")(
  "links two real workers, splits work and tries the second computer’s model", async () => {
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", randomBytes(32).toString("hex"));
    const ids: string[] = [];
    try {
      for (const invite of invites!) ids.push((await changePeer({ action: "link", invite })).link.id);
      const linked = await peers();
      expect(linked.every(p => p.online)).toBe(true);
      const check = await checkPeers();
      console.info("Verified", check.count, "numbers in", check.elapsedMs, "ms.",
        check.workers.map(w => w.shards), "parts per computer.", check.retries, "retries.");
      expect(check.workers.map(w => w.shards)).toEqual(linked.map(p => p.slots));
      const id = ids[1];
      if (linked[1].model) {
        if (linked[1].modelListening === false) {
          console.info("Computer online while its model starts. Waiting for the model port.");
          const until = Date.now() + 60_000;
          while (Date.now() < until && (await peers())[1]?.modelListening === false) await delay(500);
        }
        const upstream = await pairedModel(id);
        const result = await say(upstream, { model: upstream.model, max_tokens: 32,
          messages: [{ role: "user", content: "What is 12 plus 19? Reply with only the decimal number." }] }, AbortSignal.timeout(60_000));
        expect(result.text.trim()).toContain("31");
        console.info("Received correct streamed answer in", result.ms, "ms.");
        await choosePeer({ kind: "owner", name: "Fixture" }, { id, model: upstream.model, consent: true });
        await setPrivate({ kind: "owner", name: "Fixture" }, true, id);
        expect((await pairedModel(id)).model).toBe(upstream.model);
        expect(activePeerId()).toBe(id);
        console.info("The paired model passed Switchyard’s tool test.");
        const door = "http://door/v1/";
        const models = await think(new Request(door + "models"), "v1/models", true);
        const alias = (await models.json()).data[0].id;
        const prompt = { model: alias, max_tokens: 32, stream: false,
          messages: [{ role: "user", content: "What is 10 plus 27? Reply with only the decimal number." }] };
        const completion = await think(new Request(door + "chat/completions", {
          method: "POST", body: JSON.stringify(prompt), signal: AbortSignal.timeout(60_000),
        }), "v1/chat/completions", true);
        expect(completion.status).toBe(200);
        expect((await completion.json()).choices[0].message.content).toContain("37");
        console.info("Verified a reply through the Agent model relay in self-hosted mode.");
      }
      await changePeer({ action: "pause", id });
      await expect(pairedModel(id)).rejects.toThrow();
      const reduced = await checkPeers();
      expect(reduced.workers.map(w => w.id)).toEqual([ids[0]]);
      expect(reduced.shards).toEqual(linked[0].slots);
      await changePeer({ action: "resume", id });
      expect((await peers())[1].online).toBe(true);
      // An optional fault fixture closes the first worker on its second request in this final batch.
      if (process.env.SWITCHYARD_TEST_PEER_DROP === "1") {
        const recovered = await checkPeers();
        expect(recovered.count).toBe(check.count);
        expect(recovered.retries).toBe(1);
        expect(recovered.workers.map(w => w.shards)).toEqual([1, check.shards - 1]);
        expect((await peers())[0]).toMatchObject({ online: false, slots: 0 });
        console.info("Verified after disconnect", recovered.count, "numbers with", recovered.retries, "retry.");
      }
    } finally {
      try {
        for (const id of ids) await changePeer({ action: "unlink", id });
        expect(await peers()).toEqual([]);
      } finally { closeDb(); vi.unstubAllEnvs(); }
    }
  }, 120_000,
);
