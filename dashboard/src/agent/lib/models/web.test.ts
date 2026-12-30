import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { ask, linesOf, open } from "./web";
import { ownAddress } from "./address";

const servers: http.Server[] = [];
async function serve(answer: http.RequestListener): Promise<string> {
  const server = http.createServer(answer);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterAll(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });
afterEach(() => vi.unstubAllEnvs());

describe("asking a brain's server", () => {
  it("sends and reads JSON", async () => {
    const url = await serve((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk)).on("end", () => res.end(JSON.stringify({ method: req.method, key: req.headers["x-api-key"], origin: req.headers.origin ?? null, got: JSON.parse(text) })));
    });
    expect(await ask(url, { body: { a: 1 }, headers: { "x-api-key": "k" } })).toMatchObject({ status: 200, json: { method: "POST", key: "k", origin: null, got: { a: 1 } } });
  });

  it("does not follow to another place", async () => {
    const url = await serve((_, res) => res.writeHead(302, { location: "http://169.254.169.254/" }).end("moved"));
    expect(await ask(url)).toMatchObject({ status: 302, json: null });
    expect(await ask(url, { own: true })).toMatchObject({ status: 302, json: null });
  });

  it("gives up when nobody answers in time, and when it is told to stop", async () => {
    const url = await serve(() => {});
    await expect(ask(url, { timeoutMs: 80 })).rejects.toThrow();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    await expect(ask(url, { signal: stop.signal })).rejects.toThrow();
  });

  it("stops reading what never ends", async () => {
    const url = await serve((_, res) => { const more = setInterval(() => res.write("x".repeat(200_000)), 1); res.on("close", () => clearInterval(more)); });
    await expect(ask(url)).rejects.toThrow(/too long/);
  });

  it("goes to an address of the owner's only where it may", async () => {
    await expect(open("http://169.254.169.254/latest", { own: true })).rejects.toThrow(/may not/);
    await expect(open("http://[fe80::1]/", { own: true })).rejects.toThrow(/may not/);
    // A name is looked at when it is looked up, so it can't change its mind in between.
    const url = new URL(await serve((_, res) => res.end("{}")));
    await expect(open(`http://localhost:${url.port}/`, { own: true, lookup: (_, __, done) => done(null, [{ address: "169.254.169.254", family: 4 }]) })).rejects.toThrow(/may not/);
    await expect(open(`http://user@127.0.0.1:${url.port}/`, { own: true })).rejects.toThrow(/may not/);
    expect((await ask(ownAddress(`http://localhost:${url.port}/`, true), { own: true })).status).toBe(200);
    // Only a literal chosen by the owner can reach loopback.
    await expect(open(`http://model.test:${url.port}/`, {
      own: true, lookup: (_, __, done) => done(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]),
    })).rejects.toThrow(/may not/);
  });

  it("checks both host aliases at the socket without changing a saved address", async () => {
    vi.stubEnv("SWITCHYARD_MODEL_HOST", "host.lima.internal");
    for (const [url, expected] of [
      [ownAddress("localhost:1234", true), "host.lima.internal"],
      ["http://host.docker.internal:11434/v1", "host.docker.internal"],
    ]) {
      let lookedUp = "";
      await expect(open(url, { own: true, lookup: (host, _, done) => {
        lookedUp = host;
        done(null, [{ address: "169.254.169.254", family: 4 }, { address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]);
      } })).rejects.toThrow(/may not/);
      expect(lookedUp).toBe(expected);
    }
  });

  it("reads line by line, whatever the pieces are", async () => {
    const url = await serve(async (_, res) => {
      for (const piece of ["on", "e\ntwo\n\nth", "rée"]) { res.write(piece); await new Promise((resolve) => setTimeout(resolve, 5)); }
      res.end();
    });
    const lines: string[] = [];
    for await (const line of linesOf(await open(url))) lines.push(line);
    expect(lines).toEqual(["one", "two", "", "thrée"]);
  });
});
