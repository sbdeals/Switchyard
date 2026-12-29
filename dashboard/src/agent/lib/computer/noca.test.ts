import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runNoca, validateConnection, validateNoca, type NocaInput } from "./noca";

vi.mock("server-only", () => ({}));
const request = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ request }));

const connection = { origin: "https://fixture.example:8000", ca: rootCertificates[0], token: "fixture-token-4DJ7" };
const run = (input: NocaInput, signal?: AbortSignal) => runNoca(connection, input, signal);
const calls: { path: string; method: string; body?: unknown }[] = [];
const state = "state_1234";
const header = { state_id: state, root_id: "root_1234", expires_at: "2026-01-01T00:00:30Z" };
const dispatched = {
  dispatched: true, execution: { status: "dispatched", provider_accepted: true },
  cleanup: { status: "not_needed" },
};

/** In-memory HTTP fixtures only. An unexpected extra request fails the test. */
function reply(value: unknown, status = 200) {
  request.mockImplementationOnce((url, options, respond) => {
    expect(url.origin).toBe(connection.origin);
    expect(options).toMatchObject({
      ca: connection.ca, agent: false, rejectUnauthorized: true, signal: expect.any(AbortSignal),
      headers: { Authorization: `Bearer ${connection.token}` },
    });
    expect(options.checkServerIdentity).toBeUndefined(); // Node's built-in host check.
    return Object.assign(new EventEmitter(), {
      end(raw?: string) {
        calls.push({ path: url.pathname + url.search, method: options.method, body: raw && JSON.parse(raw) });
        const res = Readable.from([Buffer.from(JSON.stringify(value))]);
        respond(Object.assign(res, { statusCode: status }));
      },
    });
  });
}

beforeEach(() => {
  calls.length = 0;
  request.mockReset();
});

describe("NOCA controller boundary", () => {
  it("requires a bare HTTPS origin, bearer token and public CA certificate", () => {
    validateConnection(connection);
    for (const origin of ["http://fixture", "https://a:b@fixture", "https://fixture/api", "https://fixture?x", "https://fixture#x"]) {
      expect(() => validateConnection({ ...connection, origin })).toThrow();
    }
    for (const token of ["", "token\r\nx: ok", "a b"]) expect(() => validateConnection({ ...connection, token })).toThrow();
    for (const ca of ["", "not a certificate", connection.ca + "PRIVATE KEY"]) expect(() => validateConnection({ ...connection, ca })).toThrow();
  });

  it("rejects arbitrary paths, missing or mixed targets and unsafe browser URLs before sending", () => {
    for (const args of [
      { action: "/file/write" }, { action: "observe", path: "/command/execute" },
      { action: "observe", ref: "root_1234&more=evil" },
      { action: "click", ref: "@e1" }, { action: "click", state, ref: "@e1", x: 0, y: 0 },
      { action: "scroll", state, x: 20, y: 32, amount: 0 }, { action: "browser_click", index: -1 },
      { action: "browser_navigate", text: "file:///private" }, { action: "browser_navigate", text: "https://me:pw@example.test" },
    ]) expect(() => validateNoca(args)).toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([302, 401, 500])("does not retry, follow redirects or return error bodies (HTTP %i)", async status => {
    reply({ detail: connection.token }, status);
    await expect(run({ action: "observe" })).rejects.toThrow(/NOCA (returned HTTP|refused access)/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("aborts pending and future requests without forwarding the reason", async () => {
    const controller = new AbortController();
    request.mockImplementationOnce((_, options) => {
      const req = new EventEmitter();
      options.signal.addEventListener("abort", () => req.emit("error", options.signal.reason));
      return Object.assign(req, { end() {} });
    });
    const pending = run({ action: "observe" }, controller.signal);
    controller.abort(new Error(connection.token));
    await expect(pending).rejects.toThrow(/Stopped waiting/);
    await expect(run({ action: "observe" }, controller.signal)).rejects.toThrow(/Stopped waiting/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("checks command exit status and bounds results before returning them", async () => {
    reply({ success: false, return_code: 7, output: "", error: connection.token });
    await expect(run({ action: "command", text: "false" })).rejects.toThrow(/exit 7/);
    reply({ success: true, return_code: 0, output: connection.token + "a".repeat(16000) });
    const output = await run({ action: "command", text: "pwd" });
    expect(calls[1]).toEqual({ path: "/command/execute", method: "POST", body: { command: "pwd", timeout: 20 } });
    expect(output).not.toContain(connection.token);
    expect(output).toMatch(/\[truncated\]$/);
    reply({ success: false, return_code: 1, output: null, error: "Command timed out after 20 seconds" });
    await expect(run({ action: "command", text: "pwd" })).rejects.toThrow(/exit 1/);
    reply({ output: "x".repeat(4 * 1024 * 1024) });
    await expect(run({ action: "command", text: "pwd" })).rejects.toThrow(/too large/);
  });
});

describe("NOCA desktop", () => {
  it("filters before pagination and keeps every returned ID intact on a busy desktop", async () => {
    const title = "Switchyard Test Pad & Demo";
    const editor = { title, focused: false, root_id: "root_editor", capabilities: ["semantic_observe"] };
    const other = Array.from({ length: 170 }, (_, i) => ({
      title: "Other window " + i, focused: false, root_id: "root_unknown" + i, capabilities: ["visual_observe"],
    }));
    reply({ ok: true, data: { roots: [...other, editor] } });
    const result = JSON.parse(await run({ action: "observe" }));
    expect(result.truncated).toBe(true);
    expect(result.roots[0].root_id).toBe(editor.root_id);
    expect(result.roots.length).toBeLessThan(other.length);
    expect(result.roots.at(-1).root_id).toMatch(/^root_unknown\d+$/);
    reply({ ok: true, data: { roots: [editor] } });
    const filtered = JSON.parse(await run({ action: "observe", text: "Test Pad & Demo" }));
    expect(calls[1]).toMatchObject({ method: "GET", path: "/accessibility/windows?limit=500&query=Test+Pad+%26+Demo" });
    expect(filtered.truncated).toBe(false);
    expect(filtered.roots[0].title).toBe(title);
  });

  it("separates accessibility and visual IDs for the same Windows title", async () => {
    const title = "Test Pad";
    reply({ ok: true, data: { roots: [
      { title, focused: true, root_id: "root_screen", capabilities: ["visual_observe", "visual_action"] },
      { title, focused: false, root_id: "root_editor", capabilities: ["semantic_observe", "semantic_action"] },
    ] } });
    const { roots } = JSON.parse(await run({ action: "observe" }));
    expect(roots.map((item: { root_id: string }) => item.root_id)).toEqual(["root_editor", "root_screen"]);
    expect(roots[0]).not.toHaveProperty("text");
    expect(roots[1].text).toBe("visual");
    reply({ ok: true, data: { state: { header: { ...header, root_id: "root_editor" }, outline: [] } } });
    await run({ action: "observe", ref: roots[0].root_id });
    expect(calls[1]).toMatchObject({ path: "/accessibility/snapshot", body: { scope: { type: "root", root_id: "root_editor" } } });
    reply({ ok: true, data: { state: {
      header: { ...header, root_id: "root_screen" }, geometry: { image_width_px: 400, image_height_px: 300 },
    } } });
    await run({ action: "observe", ref: roots[1].root_id, text: roots[1].text });
    expect(calls[2].path).toMatch(/^\/screenshot\/\?root_id=root_screen/);
  });

  it("explains the required window capability on 404 without trying a different target", async () => {
    reply({ ok: false, error: { code: "root_not_found" } }, 404);
    await expect(run({ action: "observe", ref: "root_screen" })).rejects.toThrow(/semantic_observe root_id/);
    reply({ ok: false, error: { code: "root_not_found" } }, 404);
    await expect(run({ action: "observe", ref: "root_editor", text: "visual" })).rejects.toThrow(/visual_observe root_id/);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("returns window IDs, actionable refs and capture geometry without protected fields or pixels", async () => {
    reply({ ok: true, data: { roots: [{ root_id: header.root_id, title: "Editor", focused: true }] } });
    expect(await run({ action: "observe" })).toContain("root_1234");
    expect(calls[0]).toMatchObject({ method: "GET", path: "/accessibility/windows?limit=500" });
    const node = {
      role: "button", ref: "@e1", actions: ["click"], protected: false,
      name: { status: "present", value: "Save" }, value: { status: "not_collected" }, text: { status: "redacted", value: "private" },
    };
    reply({ ok: true, data: { state: { header, outline: [node, { ...node, ref: "@e2", protected: true, name: { status: "present", value: "password" } }] } } });
    const outline = await run({ action: "observe", ref: header.root_id });
    expect(calls[1]).toMatchObject({ path: "/accessibility/snapshot", body: { scope: { type: "root", root_id: header.root_id }, retain: true } });
    expect(outline).toContain("Save");
    expect(outline).toContain(header.expires_at);
    expect(outline).toContain("@e1");
    expect(outline).not.toMatch(/private|password/);
    reply({ ok: true, data: { state: { header, geometry: { image_width_px: 640, image_height_px: 480 }, image: "private" } } });
    const visual = await run({ action: "observe", ref: header.root_id, text: "visual" });
    expect(visual).toContain(state);
    expect(visual).toContain(header.expires_at);
    expect(visual).not.toContain("private");
    expect(calls[2].path).toMatch(/^\/screenshot\/\?root_id=root_1234/);
  });

  it.each([404, 409, 410])("asks for a new observation after stale desktop HTTP %i without retrying", async status => {
    reply({ ok: false, error: { code: "state_expired", message: connection.token } }, status);
    await expect(run({ action: "type", state, ref: "@e1", text: "abc" })).rejects.toThrow(/Observe again/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("grounds input in the requested state, without assuming the UI changed", async () => {
    const actions: [NocaInput, string, object][] = [
      [{ action: "click", state, ref: "@e1" }, "/mouse/click", { target: { ref: "@e1" } }],
      [{ action: "scroll", state, x: 0, y: 1, amount: -3 }, "/mouse/scroll", { target: { point: { space: "capture_px", x: 0, y: 1 } }, direction: "up", amount: 3 }],
      [{ action: "type", state, ref: "@e3", text: "abc" }, "/accessibility/action", { action: { action: "set_text", target: { ref: "@e3" }, text: "abc" } }],
      [{ action: "type", state, text: "abc" }, "/keyboard/type", { target: { focused: true }, text: "abc" }],
      [{ action: "key", state, text: "enter" }, "/keyboard/keyPress", { target: { focused: true }, key: "enter" }],
      [{ action: "key", state, text: "ctrl+c" }, "/keyboard/hotkey", { target: { focused: true }, keys: ["ctrl", "c"] }],
    ];
    for (const [input, path, body] of actions) {
      reply({ ok: true, data: { results: [dispatched] } });
      expect(await run(input)).toContain("dispatched");
      expect(calls.at(-1)).toEqual({ method: "POST", path, body: { ...body, state_id: state, deadline_ms: 20_000, idempotency_key: expect.any(String) } });
    }
    reply({ ok: true, data: { results: [{ ...dispatched, cleanup: { status: "partial" } }] } });
    await expect(run(actions[0][0])).rejects.toThrow(/dispatch and cleanup/);
  });
});

it("uses only its own browser sessions and drops the handle on close", async () => {
  reply({ session_id: "123456789" });
  reply({ result: "Navigated" });
  const opened = await run({ action: "browser_navigate", text: "https://example.test" });
  expect(opened).not.toContain("123456789");
  const state = opened.match(/[0-9a-f-]{36}/)![0];
  await expect(runNoca(connection, { action: "browser_read", state }, undefined, "other-thread")).rejects.toThrow(/unavailable/);
  await expect(runNoca({ ...connection, token: "a-different-token" }, { action: "browser_read", state })).rejects.toThrow(/unavailable/);
  reply({ result: { url: "https://example.test", title: "Example", interactive_elements: "[1] Input" }, screenshot: "pixels" });
  const page = await run({ action: "browser_read", state });
  expect(page).toContain("[1] Input");
  expect(page).not.toContain("pixels");
  reply({ result: "Entered" });
  await run({ action: "browser_fill", state, index: 1, text: "abc" });
  reply({ result: "Clicked" });
  await run({ action: "browser_click", state, index: 2 });
  reply({ result: "Closed" });
  await run({ action: "browser_close", state });
  await expect(run({ action: "browser_read", state })).rejects.toThrow(/unavailable/);
  expect(calls.map(c => c.path)).toEqual([
    "/session/initiate", "/navigation/go_to_url", "/state/get_current_state",
    "/interaction/input_text", "/interaction/click_element", "/session/cleanup",
  ]);
  for (const call of calls.slice(1)) expect(call.body).toMatchObject({ session_id: "123456789" });
});
