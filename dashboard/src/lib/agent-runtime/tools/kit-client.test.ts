import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentError } from "../errors";
import type { ToolContext } from "./contract";
import { kitClient, KitError } from "./kit-client";

vi.mock("server-only", () => ({}));

const network = vi.fn<typeof fetch>();
const project = {
  projectId: "desk", organizationId: "group",
  home: {
    url: "https://house.example", token: "home-canary", entities: ["light.office", "sensor.office"],
    rooms: { "light.office": "Office" },
  },
  papers: {
    url: "https://files.example/paperless/", token: "papers-canary",
    ids: { amount: 1, due: 2, toPay: 3 }, currency: "EUR", timezone: "Europe/Paris",
  },
  films: {
    url: "https://cinema.example", token: "films-canary", familyToken: "family-canary",
    userId: "viewer", ownerPassword: "pw-canary",
  },
};
const setup = (...entries: unknown[]) => vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify(entries));
function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    projectId: "desk", organizationId: "group", actorId: "user", role: "owner",
    snapshot: { scope: { projectId: "desk" } }, signal: new AbortController().signal,
    ...overrides,
  } as ToolContext;
}

const auth = (index: number) => new Headers(network.mock.calls[index][1]?.headers).get("Authorization");
const url = (index: number) => new URL(String(network.mock.calls[index][0]));
beforeEach(() => {
  setup(project);
  vi.stubGlobal("fetch", network.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("server-side kit configuration", () => {
  it("selects exactly one project and organization and checks the authorized snapshot", () => {
    const other = { ...project, organizationId: "other", home: { ...project.home, entities: ["lock.gate"] } };
    setup(other, project);
    expect(kitClient(context(), "home").entities).toEqual(project.home.entities);
    expect(() => kitClient(context({ organizationId: undefined }), "home")).toThrow(KitError);
    expect(() => kitClient(context({ environmentId: "other" }), "home")).toThrow(KitError);
    expect(() => kitClient(context({ projectId: "other" }), "home")).toThrow(KitError);
    setup(project, project);
    expect(() => kitClient(context(), "home")).toThrow(AgentError);
    setup({ ...project, organizationId: undefined });
    expect(() => kitClient(context(), "home")).toThrow(KitError);
    expect(kitClient(context({ organizationId: undefined }), "home").rooms).toEqual(project.home.rooms);
    expect(network).not.toHaveBeenCalled();
  });

  it("keeps secrets and raw parser errors private when setup is missing or malformed", () => {
    for (const malformed of ["", "{pw-canary", "[]", "{}", '[{"projectId":"desk","organizationId":"group"}]']) {
      vi.stubEnv("SWITCHYARD_AGENT_KITS", malformed);
      expect(() => kitClient(context(), "films")).toThrow("Jellyfin is not configured for this project.");
    }
    for (const home of [
      { ...project.home, entities: [] }, { ...project.home, entities: ["*"] },
      { ...project.home, token: "leak\r\nX-Auth: injected" }, { ...project.home, token: "" },
    ]) {
      setup({ ...project, home });
      expect(() => kitClient(context(), "home")).toThrow(KitError);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it("ties the review to the selected kit, scope, credential, and mapping", () => {
    const stamp = kitClient(context(), "home").stamp;
    expect(stamp).toMatch(/^[a-f0-9]{64}$/);
    setup({ ...project, films: undefined });
    expect(kitClient(context(), "home").stamp).toBe(stamp);
    for (const changes of [
      { url: "https://other.example" }, { token: "new-secret" }, { entities: ["lock.gate"] },
    ]) {
      setup({ ...project, home: { ...project.home, ...changes } });
      expect(kitClient(context(), "home").stamp).not.toBe(stamp);
    }
    setup({ ...project, organizationId: "another" });
    expect(kitClient(context({ organizationId: "another" }), "home").stamp).not.toBe(stamp);
    expect(JSON.stringify(kitClient(context({ organizationId: "another" }), "films"))).not.toMatch(/canary|example/);
  });

  it("refuses credentials, fragments, query strings, traversal, and untrusted cleartext endpoints", () => {
    for (const candidate of [
      "ftp://files.example", "https://bob@files.example", "https://files.example/a?b", "https://files.example#test",
      "https://files.example/%2f", "https://files.example/a/../b", "http://169.254.169.254", "http://files.example",
      "http://100.100.100.200", "http://192.0.2.4", "https://files.example\\slash", "https://files.example\n",
    ]) {
      setup({ ...project, papers: { ...project.papers, url: candidate, allowHttp: true } });
      expect(() => kitClient(context(), "papers")).toThrow(KitError);
    }
    const home = { ...project.home, url: "http://192.168.1.4:8123" };
    setup({ ...project, home });
    expect(() => kitClient(context(), "home")).toThrow(KitError);
    setup({ ...project, home: { ...home, allowHttp: true } });
    expect(kitClient(context(), "home").entities).toEqual(home.entities);
    expect(network).not.toHaveBeenCalled();
  });
});

describe("kit requests", () => {
  it("sends the Paperless version, encoded search, JSON updates and multipart upload only to the configured prefix", async () => {
    network.mockResolvedValueOnce(Response.json({ results: [] }))
      .mockResolvedValueOnce(Response.json({ id: 7 }))
      .mockResolvedValueOnce(Response.json("paper-task"));
    const client = kitClient(context(), "papers");
    expect(client).toMatchObject({ ids: project.papers.ids, currency: "EUR", timezone: "Europe/Paris" });
    const query = { query: "https://other.example/?a=b&c#z", page: "2" };
    await expect(client.request("GET", "/api/documents/", { query })).resolves.toEqual({ results: [] });
    expect(url(0).origin + url(0).pathname).toBe("https://files.example/paperless/api/documents/");
    expect(Object.fromEntries(url(0).searchParams)).toEqual(query);
    expect(network.mock.calls[0][1]).toMatchObject({
      method: "GET", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Authorization: "Token papers-canary", Accept: "application/json; version=10" },
    });
    await client.request("PATCH", "/api/documents/7/", { json: { title: "Legal" } });
    expect(network.mock.calls[1][1]).toMatchObject({
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"title":"Legal"}',
    });
    const form = new FormData();
    form.set("document", new Blob(["data"]), "test.txt");
    await expect(client.request("POST", "/api/documents/post_document/", { form })).resolves.toBe("paper-task");
    expect(network.mock.calls[2][1]?.body).toBe(form);
    expect(new Headers(network.mock.calls[2][1]?.headers).has("Content-Type")).toBe(false);
  });

  it("keeps resource paths relative and refuses redirects without retrying", async () => {
    const client = kitClient(context(), "films");
    for (const path of [
      "https://other.example/Items", "//other.example", "/\\other.example", "/../Items",
      "/Sessions/%2e%2e/Users", "/Items#query", "/Items\r\n", "/Items//Users",
    ]) await expect(client.request("GET", path)).rejects.toBeInstanceOf(KitError);
    expect(network).not.toHaveBeenCalled();
    network.mockResolvedValueOnce(Response.redirect("https://other.example", 307));
    await expect(client.request("GET", "/Items")).rejects.toMatchObject({ httpStatus: 307 });
    expect(network).toHaveBeenCalledOnce();
    expect(network.mock.calls[0][1]?.redirect).toBe("error");
  });

  it("allows only the resource paths needed by each credential", async () => {
    const papers = kitClient(context(), "papers"), films = kitClient(context(), "films");
    await expect(papers.request("GET", "/api/users/")).rejects.toBeInstanceOf(KitError);
    await expect(papers.request("PATCH", "/api/tasks/")).rejects.toBeInstanceOf(KitError);
    await expect(films.request("GET", "/Users")).rejects.toBeInstanceOf(KitError);
    await expect(films.request("GET", "/Sessions", { asFamily: true })).rejects.toBeInstanceOf(KitError);
    await expect(films.request("POST", "/QuickConnect/Authorize")).rejects.toBeInstanceOf(KitError);
    expect(network).not.toHaveBeenCalled();
  });

  it("restricts Home Assistant reads and service targets to the configured devices", async () => {
    const client = kitClient(context(), "home");
    await expect(client.request("GET", "/api/states")).rejects.toBeInstanceOf(KitError);
    await expect(client.request("GET", "/api/states/light.unlisted")).rejects.toBeInstanceOf(KitError);
    for (const json of [
      { entity_id: "all" }, { entity_id: "sensor.office" }, { entity_id: ["light.office", "light.unlisted"] },
      { area_id: "area", entity_id: "light.office" }, { device_id: "other" }, {},
    ]) await expect(client.request("POST", "/api/services/light/turn_on", { json })).rejects.toBeInstanceOf(KitError);
    expect(network).not.toHaveBeenCalled();
    network.mockResolvedValueOnce(Response.json({ entity_id: "light.office" })).mockResolvedValueOnce(Response.json([]));
    await client.request("GET", "/api/states/light.office");
    await client.request("POST", "/api/services/light/turn_on", { json: { entity_id: ["light.office"] } });
    expect(auth(0)).toBe("Bearer home-canary");
    expect(auth(1)).toBe("Bearer home-canary");
    expect(url(1).href).toBe("https://house.example/api/services/light/turn_on");
  });

  it("bounds response bodies and discards upstream errors, malformed JSON, and decoded credential echoes", async () => {
    const client = kitClient(context(), "films");
    network.mockRejectedValueOnce(new Error("canary from transport https://cinema.example"))
      .mockResolvedValueOnce(new Response("canary from response", { status: 401 }))
      .mockResolvedValueOnce(new Response("{parse-canary"))
      .mockResolvedValueOnce(new Response('{"title":"films-\\u0063anary"}'))
      .mockResolvedValueOnce(Response.json({ title: project.films.familyToken }))
      .mockResolvedValueOnce(Response.json({ title: project.films.ownerPassword }))
      .mockResolvedValueOnce(new Response("{}", { headers: { "content-length": String(20 * 1024 * 1024) } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(16 * 1024 * 1024 + 1)));
    for (let i = 0; i < 8; i++) {
      const err = await client.request("GET", "/Items").catch(e => e);
      expect(err).toBeInstanceOf(KitError);
      expect(err.message).not.toMatch(/example|canary|parse|cinema|transport/i);
      expect(err.cause).toBeUndefined();
      expect(err.httpStatus).toBe(i === 1 ? 401 : 0);
    }
  });

  it("cancels pending reads and doesn't send a request after cancellation", async () => {
    const stop = new AbortController();
    const client = kitClient(context({ signal: stop.signal }), "papers");
    const cancel = vi.fn();
    network.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const first = client.request("GET", "/api/documents/");
    await Promise.resolve();
    stop.abort(new Error("secret cancellation reason"));
    await expect(first).rejects.toThrow("Paperless request cancelled or timed out.");
    expect(cancel).toHaveBeenCalledOnce();
    await expect(client.request("GET", "/api/documents/")).rejects.toThrow("Paperless request cancelled or timed out.");
    expect(network).toHaveBeenCalledOnce();
  });
});

describe("Jellyfin roles", () => {
  it("uses distinct assistant and family tokens and refuses to write with the family account", async () => {
    const client = kitClient(context(), "films");
    expect(client).toMatchObject({ userId: "viewer", hasFamily: true });
    network.mockResolvedValueOnce(Response.json({ Items: [] })).mockResolvedValueOnce(Response.json({ Items: [] }));
    await client.request("GET", "/Items");
    await client.request("GET", "/Items", { asFamily: true });
    expect(auth(0)).toContain('DeviceId="switchyard-assistant", Version="1", Token="films-canary"');
    expect(auth(1)).toContain('DeviceId="switchyard-family", Version="1", Token="family-canary"');
    await expect(client.request("POST", "/Sessions/tv/Playing", { asFamily: true })).rejects.toBeInstanceOf(KitError);
    setup({ ...project, films: { ...project.films, familyToken: undefined, ownerPassword: undefined } });
    const limited = kitClient(context(), "films");
    await expect(limited.request("GET", "/Items", { asFamily: true })).rejects.toBeInstanceOf(KitError);
    await expect(limited.asOwner(async () => true)).rejects.toThrow("Quick Connect is not configured");
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("authenticates only for the owner operation and accepts bodyless responses", async () => {
    const client = kitClient(context(), "films");
    network.mockResolvedValueOnce(Response.json({ AccessToken: "temporary-canary" }))
      .mockResolvedValueOnce(Response.json([{ Name: "Family" }]))
      .mockResolvedValueOnce(Response.json(true))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await client.asOwner(async request => {
      await expect(request("GET", "/Users")).resolves.toEqual([{ Name: "Family" }]);
      await expect(request("POST", "/QuickConnect/Authorize", { query: { code: "123456", userId: "f" } })).resolves.toBe(true);
    });
    await expect(client.request("POST", "/Sessions/tv/Playing")).resolves.toBeUndefined();
    expect(network.mock.calls.map((_, i) => url(i).pathname)).toEqual([
      "/Users/AuthenticateByName", "/Users", "/QuickConnect/Authorize", "/Sessions/Logout", "/Sessions/tv/Playing",
    ]);
    expect(network.mock.calls[0][1]?.body).toBe('{"Username":"owner","Pw":"pw-canary"}');
    expect(auth(0)).not.toContain("Token=");
    expect(auth(1)).toContain('Token="temporary-canary"');
    expect(auth(2)).toBe(auth(1));
    expect(auth(3)).toBe(auth(1));
    expect(auth(4)).toContain('Token="films-canary"');
  });

  it("restricts owner permissions and revokes the temporary session even after cancellation", async () => {
    const stop = new AbortController();
    const client = kitClient(context({ signal: stop.signal }), "films");
    network.mockResolvedValueOnce(Response.json({ AccessToken: "temporary-canary" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(client.asOwner(async request => {
      await expect(request("POST", "/Users")).rejects.toBeInstanceOf(KitError);
      await expect(request("GET", "/Items")).rejects.toBeInstanceOf(KitError);
      stop.abort();
      await request("GET", "/Users");
    })).rejects.toThrow("Jellyfin request cancelled or timed out.");
    expect(network).toHaveBeenCalledTimes(2);
    expect(url(1).pathname).toBe("/Sessions/Logout");
    expect(network.mock.calls[1][1]?.signal?.aborted).toBe(false);
  });

  it("blocks a retained owner callback even when Jellyfin could not confirm logout", async () => {
    const client = kitClient(context(), "films");
    network.mockResolvedValueOnce(Response.json({ AccessToken: "temporary-canary" }))
      .mockRejectedValueOnce(new Error("unknown logout status"));
    const expired = await client.asOwner(async request => request);
    await expect(expired("GET", "/Users")).rejects.toBeInstanceOf(KitError);
    expect(network).toHaveBeenCalledTimes(2);
  });
});
