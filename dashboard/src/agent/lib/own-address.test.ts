import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARRANGEMENT_SCRIPT, forPrograms, goOn, isOwnName, MOVE_SCRIPT, onThisComputer, OWN_NAME_KEY, STAY, stayedOnce } from "./own-address";

const OWN = "switchyard-k3f5x2ab7c.localhost";

it("knows an address that every program on this computer shares", () => {
  for (const address of ["http://localhost:3001", "http://127.0.0.1:3001", "http://[::1]:3001"]) expect(onThisComputer(new URL(address))).toBe(true);
  // With https there is a certificate for one name. The others belong to somebody else, or are Switchyard's own.
  for (const address of ["https://localhost", `http://${OWN}:3001`, "http://192.168.1.20:3001", "https://switchyard.example.com", "http://shop.localhost"]) {
    expect(onThisComputer(new URL(address))).toBe(false);
  }
});

it("knows Switchyard's own name when it sees one", () => {
  expect(isOwnName(OWN)).toBe(true);
  for (const name of ["switchyard.localhost", "switchyard-.localhost", `${OWN}.evil.test`, `evil.test/${OWN}`, OWN.toUpperCase(), "switchyard-shop.localhost", "", null]) {
    expect(isOwnName(name)).toBe(false);
  }
});

it("a program, a copied link and a sheet of paper get the name that every program knows", () => {
  expect(forPrograms(`http://${OWN}:3001`)).toBe("http://localhost:3001");
  expect(forPrograms(`http://${OWN}:3001/agent/apps?service=abc&tab=logs#x`)).toBe("http://localhost:3001/agent/apps?service=abc&tab=logs#x");
  expect(forPrograms(`http://${OWN}`)).toBe("http://localhost");
  for (const other of ["https://switchyard.example.com/agent/apps", "http://localhost:3001", `http://evil.test/http://${OWN}/`]) expect(forPrograms(other)).toBe(other);
});

/** A browser: what it keeps for each address, whether it finds the own name (null: it never hears of it), and where it goes. */
function browser(address: string, { finds = true as boolean | null, answersAfter = 20, agent = "Mozilla/5.0 Firefox/147.0", kept = {} as Record<string, string> } = {}) {
  const seen = { went: null as string | null, asked: [] as string[], hidden: false, address: null as string | null };
  const url = new URL(address);
  const location = Object.assign(url, { replace: (to: string | URL) => { seen.went = String(to); } });
  const store = new Map(Object.entries(kept));
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    key: (at: number) => [...store.keys()][at] ?? null, get length() { return store.size; },
  };
  class Image {
    onload?: () => void; onerror?: () => void;
    set src(from: string) {
      seen.asked.push(from);
      const found = !from.includes(OWN) || finds;
      if (found !== null) setTimeout(() => (found ? this.onload?.() : this.onerror?.()), answersAfter);
    }
  }
  const page = {
    location, localStorage, Image, setTimeout, clearTimeout, URL, JSON, encodeURIComponent, decodeURIComponent, navigator: { userAgent: agent },
    document: { documentElement: { setAttribute: () => { seen.hidden = true; }, removeAttribute: () => { seen.hidden = false; } } },
    history: { replaceState: (_state: unknown, _title: string, to: string) => { seen.address = to; } },
  };
  return { seen, store, page };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("after signing in", () => {
  const go = { name: OWN, ticket: "t1" };
  const from = async (address: string, options: Parameters<typeof browser>[1] = {}, ms = 3_000) => {
    const { seen, store, page } = browser(address, options);
    for (const [name, value] of Object.entries(page)) if (!["URL", "JSON", "setTimeout", "clearTimeout"].includes(name)) vi.stubGlobal(name, value);
    const gone = goOn(go, "/agent/apps?service=1");
    await vi.advanceTimersByTimeAsync(ms);
    await gone;
    return { seen, store };
  };

  it("goes on at the own name, remembers it, and takes along what this browser keeps", async () => {
    const { seen, store } = await from("http://localhost:3001/login", { kept: { "switchyard-theme": "light", "switchyard:positions:v2": '{"a":{"x":1}}', other: "stays" } });
    const went = new URL(seen.went!);
    expect(went.origin + went.pathname + went.search).toBe(`http://${OWN}:3001/api/session/take?ticket=t1&next=%2Fagent%2Fapps%3Fservice%3D1`);
    expect(seen.asked[0]).toBe(`http://${OWN}:3001/favicon.ico`);
    expect(store.get(OWN_NAME_KEY)).toBe(OWN);

    // There, the first script of the page puts it back, unless there is something newer.
    const there = browser(`http://${OWN}:3001/agent/apps?service=1${went.hash}`, { kept: { "switchyard-theme": "dark" } });
    runInNewContext(ARRANGEMENT_SCRIPT, there.page);
    expect(Object.fromEntries(there.store)).toEqual({ "switchyard-theme": "dark", "switchyard:positions:v2": '{"a":{"x":1}}' });
    expect(there.seen.address).toBe("/agent/apps?service=1");
  });

  it("stays where it is when this browser doesn't find such names, and doesn't go to one that it remembers", async () => {
    const { seen, store } = await from("http://localhost:3001/login", { finds: false, kept: { [OWN_NAME_KEY]: OWN } });
    expect(seen.went).toBe("http://localhost:3001/api/session/take?ticket=t1&next=%2Fagent%2Fapps%3Fservice%3D1");
    expect(store.has(OWN_NAME_KEY)).toBe(false);
  });

  it("the same when it gets no answer at all", async () => {
    const { seen } = await from("http://localhost:3001/login", { finds: null });
    expect(new URL(seen.went!).origin).toBe("http://localhost:3001");
  });

  it("goes to the own name when this computer is busy as well: at localhost every app would see the sign-in", async () => {
    const { seen } = await from("http://localhost:3001/login", { answersAfter: 8_000 }, 10_000);
    expect(new URL(seen.went!).hostname).toBe(OWN);
  });

  it("never looks for it with https: there the same port without it can belong to somebody else", async () => {
    const { seen } = await from("https://localhost/login");
    expect(seen).toMatchObject({ asked: [], went: "https://localhost/api/session/take?ticket=t1&next=%2Fagent%2Fapps%3Fservice%3D1" });
  });
});

describe("a page at localhost, for a browser that was here before", () => {
  const open = async (address: string, options: Parameters<typeof browser>[1] = {}, ms = 3_000) => {
    const { seen, store, page } = browser(address, options);
    runInNewContext(MOVE_SCRIPT, page);
    await vi.advanceTimersByTimeAsync(ms);
    return { seen, store };
  };
  const kept = { [OWN_NAME_KEY]: OWN };

  it("goes to the own name before anything is shown", async () => {
    const { seen } = await open("http://localhost:3001/login?next=%2Fagent%2Fapps", { kept });
    expect(seen).toMatchObject({ went: `http://${OWN}:3001/login?next=%2Fagent%2Fapps`, hidden: true });
  });

  it("stays, shows itself and forgets the name when it doesn't open", async () => {
    for (const finds of [false, null]) {
      const { seen, store } = await open("http://localhost:3001/login", { kept, finds });
      expect(seen).toMatchObject({ went: null, hidden: false });
      expect(store.size).toBe(0);
    }
  });

  it("waits for a computer that is busy, and doesn't ask for the password again", async () => {
    const { seen, store } = await open("http://localhost:3001/login", { kept, answersAfter: 8_000 }, 7_000);
    expect(seen).toMatchObject({ went: null, hidden: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toMatchObject({ went: `http://${OWN}:3001/login`, hidden: true });
    expect(store.get(OWN_NAME_KEY)).toBe(OWN);
  });

  it("never goes anywhere else", async () => {
    for (const name of ["", "evil.test", `${OWN}.evil.test`, `x@evil.test/${OWN}`]) {
      expect((await open("http://localhost:3001/login", { kept: { [OWN_NAME_KEY]: name } })).seen).toMatchObject({ went: null, asked: [], hidden: false });
    }
    for (const address of [`http://${OWN}:3001/login`, "http://192.168.1.20:3001/login", "https://localhost/login"]) expect((await open(address, { kept })).seen.asked).toEqual([]);
    expect((await open("http://localhost:3001/login", { kept, agent: "Electron/43.0.0" })).seen.asked).toEqual([]);
    expect((await open("http://localhost:3001/login")).seen.asked).toEqual([]);
  });

  it("goes from every page: an app at localhost can put somebody else's sign-in there", async () => {
    expect((await open("http://localhost:3001/agent/apps?service=1", { kept })).seen).toMatchObject({ went: `http://${OWN}:3001/agent/apps?service=1`, hidden: true });
  });

  it("stays where it is asked for the password, and still knows the name after a reload", async () => {
    const { seen, store } = await open(`http://localhost:3001/login?next=%2Fagent%2Fapps${STAY}`, { kept });
    // A browser that sends the form itself, before the page takes over, comes back to the same address.
    expect(seen).toMatchObject({ went: null, asked: [], hidden: false, address: null });
    expect(store.get(OWN_NAME_KEY)).toBe(OWN);
    // Every other page would show whatever sign-in is at localhost.
    expect((await open(`http://localhost:3001/agent/apps?service=1${STAY}`, { kept })).seen.went).toBe(`http://${OWN}:3001/agent/apps?service=1${STAY}`);
  });

  it("a bookmark of that page leads to the own name again", () => {
    const after = (address: string) => { const { seen, page } = browser(address); vi.stubGlobal("location", page.location); vi.stubGlobal("history", page.history); stayedOnce(); return seen.address; };
    expect(after(`http://localhost:3001/login?next=%2Fagent%2Fapps${STAY}`)).toBe("/login?next=%2Fagent%2Fapps");
    expect(after("http://localhost:3001/login?next=%2Fagent%2Fapps")).toBeNull();
  });
});

it("a link can't change what a browser keeps, except at the own name and with keys of Switchyard", () => {
  const hash = `#moved=${encodeURIComponent(JSON.stringify({ "switchyard-theme": "light", evil: "1", "switchyard-own-name": "evil.test", "switchyard:x": 5 }))}`;
  const put = (address: string) => { const { page, store, seen } = browser(address + hash); runInNewContext(ARRANGEMENT_SCRIPT, page); return { kept: Object.fromEntries(store), seen }; };
  expect(put(`http://${OWN}:3001/`)).toMatchObject({ kept: { "switchyard-theme": "light" }, seen: { address: "/" } });
  expect(put(`http://${OWN}:3001/`).kept).toEqual({ "switchyard-theme": "light" });
  expect(put("http://localhost:3001/").kept).toEqual({});
  const { page, seen } = browser(`http://${OWN}:3001/#moved=%`);
  expect(() => runInNewContext(ARRANGEMENT_SCRIPT, page)).not.toThrow();
  expect(seen.address).toBe("/");
});
