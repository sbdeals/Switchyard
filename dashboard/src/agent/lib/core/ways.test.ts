// @vitest-environment node
import { createServer, request, type RequestListener, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { NextRequest } from "next/server";
import { openSession, sealSession, sessionFromRequest } from "../session";
import { proxy } from "@/proxy";
import { WAY_HEADER, wayIn, written } from "./way-header";
import { isGoodOn, watchWays, wayOf, type Way } from "./ways";

/** The dashboard's own container: the network that apps share, and Docker's bridge to this computer. */
const own = {
  lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
  eth0: [{ address: "10.0.1.166", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "10.0.1.166/24" }],
  eth1: [
    { address: "172.18.0.19", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "172.18.0.19/16" },
    { address: "fd00:18::19", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "", internal: false, cidr: "fd00:18::19/64", scopeid: 0 },
  ],
} as const;

describe("the way of a request", () => {
  it.each([
    ["the browser on this computer, which Docker lets in by its bridge", "172.18.0.1", "here"],
    ["the health check in the container", "127.0.0.1", "here"],
    ["the same, as Node writes it for both kinds of address", "::ffff:127.0.0.1", "here"],
    ["the same", "::1", "here"],
    ["Switchyard itself, by its own address", "10.0.1.166", "here"],
    ["a program on this computer that goes by the address for the others", "192.168.1.5", "around"],
    ["another computer at home", "192.168.1.20", "outside"],
    ["somebody on the internet", "203.0.113.7", "outside"],
    ["the same, with a new address", "2001:db8::7", "outside"],
    ["an app on the shared network", "10.0.1.167", "inside"],
    ["the same, as Node writes it for both kinds of address", "::ffff:10.0.1.167", "inside"],
    ["an app on the bridge", "172.18.200.3", "inside"],
    ["an app on the bridge, with a new address", "fd00:18::20", "inside"],
    ["nobody knows", undefined, "inside"],
    ["nothing that is an address", "somewhere", "inside"],
  ])("%s", (_who, peer, wanted) => {
    vi.stubEnv("SWITCHYARD_HOST_IP", " 192.168.1.5 ");
    expect(wayOf(peer, own as never)).toBe(wanted);
    vi.unstubAllEnvs();
  });
});

it("a sign-in is good on the way on which it was given, and on those that no app can take", () => {
  const goodOn = (given: Way) => (["outside", "around", "here", "inside"] as const).filter((way) => isGoodOn(given, way));
  // An app reaches a port of this computer from "here", and the shared network from "inside". It never comes from outside.
  expect(goodOn("outside")).toEqual(["outside"]);
  // The browser on this computer, at the address for the others. Only an app that shares the whole network of the computer comes like this.
  expect(goodOn("around")).toEqual(["outside", "around"]);
  expect(goodOn("here")).toEqual(["outside", "around", "here"]);
  // Behind a router or a tunnel in a container, everybody comes from inside.
  expect(goodOn("inside")).toEqual(["outside", "around", "here", "inside"]);
  // Older sign-ins, and those of the desktop app, say nothing.
  expect(isGoodOn(undefined, "inside")).toBe(true);
  // What isn't known counts as the worst.
  expect([isGoodOn("here", undefined), isGoodOn("inside", undefined)]).toEqual([false, true]);
});

describe("on every request", () => {
  let server: Server;
  /** The same for somebody at another computer. */
  let far: Server;
  let early: Promise<string>[];
  const portOf = (at: Server) => (at.address() as AddressInfo).port;
  const seal = (via?: string) => `switchyard_session=${sealSession({ dokployCookie: "a=b", email: "sam@example.test", ...(via ? { via: via as never } : {}) })}`;
  /** What the pages get to see of a request. */
  const send = (headers: Record<string, string> = {}, to = server, path = "/"): Promise<string> => new Promise((done, failed) => {
    request({ host: "127.0.0.1", port: portOf(to), path, headers }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (piece) => { text += piece; }).on("end", () => done(text));
    }).on("error", failed).end();
  });

  beforeAll(async () => {
    vi.stubEnv("SWITCHYARD_SESSION_SECRET", "ways-test-secret");
    // Next takes requests before Switchyard has started, and holds them until then.
    let start = () => {};
    const started = new Promise<void>((go) => { start = go; });
    let arrived = 0;
    const pages: RequestListener = async (incoming, response) => {
      arrived++;
      await started;
      const headers = incoming.headers as Record<string, string>;
      // After a form that leads to another page, Next asks itself for that page. It passes on what it was asked with, and the new cookie.
      if (incoming.url === "/form") return void response.end(await send({ ...headers, cookie: seal("outside") }));
      response.end(`${wayIn(new Headers(headers))} ${headers.cookie}`);
    };
    server = createServer(pages);
    far = createServer(pages).on("connection", (socket) => { Object.defineProperty(socket, "remoteAddress", { value: "203.0.113.7" }); });
    await Promise.all([server, far].map((each) => new Promise<void>((ready) => { each.listen(0, "127.0.0.1", ready); })));
    early = [send({ [WAY_HEADER]: "outside", cookie: `theme=dark; ${seal("outside")}` }), send({ cookie: "theme=dark" }), new Promise((done) => {
      const ask = `GET / HTTP/1.1\r\nHost: localhost\r\n${WAY_HEADER}: outside\r\nCookie: theme=dark\r\n`;
      let text = "";
      connect(portOf(server), "127.0.0.1", function () { this.write(`${ask}\r\n${ask}Connection: close\r\n\r\n`); })
        .setEncoding("utf8").on("data", (piece) => { text += piece; }).on("close", () => done((text.match(/^.*theme=dark/gm) ?? []).join(", ")));
    })];
    await vi.waitFor(() => { expect(arrived).toBe(4); }, 10_000);
    watchWays();
    watchWays();
    start();
  });
  afterAll(() => { server.close(); far.close(); vi.unstubAllEnvs(); });

  it("Switchyard writes the way down, whatever the program says that sends it", async () => {
    expect(await send()).toBe("here undefined");
    expect(await send({ [WAY_HEADER]: "outside" })).toBe("here undefined");
    expect(await send({ "X-Switchyard-Way": "outside" })).toBe("here undefined");
  });

  it("a sign-in from another way isn't there", async () => {
    // This test comes from this computer, as an app does that goes by a port.
    expect(await send({ cookie: `a=1; ${seal("outside")}; b=2` })).toBe("here a=1; b=2");
    expect(await send({ cookie: seal("outside") })).toBe("here undefined");
    expect(await send({ cookie: `${seal("here")}; ${seal("outside")}` })).toBe("here undefined");
    expect(await send({ cookie: `${seal("here")}; ${seal("here")}` })).toBe("here undefined");
    for (const good of [seal("here"), seal("inside"), seal(), "switchyard_session=nonsense", "switchyard_session=", "switchyard_session"]) {
      expect(await send({ cookie: `a=1; ${good}` })).toBe(`here a=1; ${good}`);
    }
  });

  it("nor is one that is only written differently: what reads it later would still understand it", async () => {
    const token = seal("outside").slice("switchyard_session=".length);
    const hex = (letter: string) => `%${letter.charCodeAt(0).toString(16)}`;
    const ways = {
      "the first letter": hex(token[0]) + token.slice(1),
      "the last letter": token.slice(0, -1) + hex(token.at(-1)!),
      "every letter": [...token].map(hex).join(""),
      "in capitals": hex(token[0]).toUpperCase() + token.slice(1),
      "a letter that counts for nothing": `${token.slice(0, 5)}%20${token.slice(5)}`,
      "the same, unwritten": `${token.slice(0, 5)}.${token.slice(5)}`,
      "in quotes": `"${token}"`,
      "a space in front": ` ${token}`,
      "a tab in front": `\t${token}`,
      "the other two letters": token.replaceAll("-", "+").replaceAll("_", "/"),
      "with its end": `${token}==`,
    };
    for (const [how, value] of Object.entries(ways)) {
      const seen = (await send({ cookie: `a=1; switchyard_session=${value}; b=2` })).slice("here ".length);
      const later = new Request("http://localhost", { headers: { cookie: seen } });
      expect([how, sessionFromRequest(later), openSession(new NextRequest(later).cookies.get("switchyard_session")?.value)]).toEqual([how, null, null]);
    }
  });

  it("whatever stands around it", async () => {
    const bad = seal("outside");
    for (const cookie of [`${bad};a=1`, `;;${bad}`, `a=1;\t${bad}`, `a=1;\u00a0${bad}`, `switchyard_session=nonsense; ${bad}`, `${bad}; ${bad.replace("=", "=%")}`, `a="1; ${bad}"`, `switchyard_session; ${bad}`, bad.replace("=", " =")]) {
      const later = new Request("http://localhost", { headers: { cookie: (await send({ cookie })).slice("here ".length) } });
      expect([cookie, sessionFromRequest(later), openSession(new NextRequest(later).cookies.get("switchyard_session")?.value)]).toEqual([cookie, null, null]);
    }
  });

  it("a sign-in from another computer is still there when Next asks itself for the page after a form", async () => {
    expect(await send({ cookie: seal("outside") }, far)).toMatch(/^outside switchyard_session=/);
    expect(await send({}, far, "/form")).toMatch(/^outside switchyard_session=/);
    // A program on this computer that says the same gets nothing.
    expect(await send({ [WAY_HEADER]: "outside" }, server, "/form")).toBe("here undefined");
  });

  it("all this also for requests that came before Switchyard had started", async () => {
    // Where a second one came from that was sent along with the first isn't known, and src/proxy.ts turns it away.
    expect(await Promise.all(early)).toEqual(["here theme=dark", "here theme=dark", "here theme=dark, undefined theme=dark"]);
  });
});

it("reads only what it has written itself", () => {
  const good = written("outside");
  expect(wayIn(new Headers({ [WAY_HEADER]: good }))).toBe("outside");
  for (const other of ["", "outside", "outside undefined", `${good}x`, `here, ${good}`]) expect(wayIn(new Headers({ [WAY_HEADER]: other }))).toBeUndefined();
  expect(wayIn(new Headers())).toBeUndefined();
});

it("nobody gets past the gate if it isn't known where they come from", () => {
  const ask = (headers: Record<string, string>) => proxy(new NextRequest("http://localhost:3001/api/agent/workspace", { headers: { cookie: "switchyard_session=x", ...headers } })).status;
  expect([ask({}), ask({ [WAY_HEADER]: "outside" }), ask({ [WAY_HEADER]: written("inside") })]).toEqual([503, 503, 200]);
});
