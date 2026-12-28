// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
let answer: unknown = { id: "owner" };
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async () => answer }));

const { publish } = await import("@/agent/lib/core/live");
const { GET } = await import("./route");

const line = new AbortController();
afterEach(() => line.abort());

it("tells a page what happens, and leaves the word 'open' to the browser", async () => {
  const response = await GET(new Request("http://switchyard.test/api/agent/live", { signal: line.signal }));
  const reader = response.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  // An event of that name reaches the same listener as the browser's own: every page would load its data twice.
  expect(await read()).toMatch(/^: .*\n\n$/);
  publish({ kind: "workspace" } as never);
  expect(await read()).toBe('data: {"kind":"workspace"}\n\n');
});

it("ends for somebody who isn't an owner any more, or signed out", async () => {
  vi.useFakeTimers();
  try {
    for (const status of [401, 403]) {
      answer = { id: "owner" };
      const response = await GET(new Request("http://switchyard.test/api/agent/live"));
      const reader = response.body!.getReader();
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      await read();
      await vi.advanceTimersByTimeAsync(65_000);
      publish({ kind: "workspace" } as never);
      answer = Response.json({}, { status });
      await vi.advanceTimersByTimeAsync(31_000);
      publish({ kind: "secret" } as never);
      const rest: string[] = [];
      for (let piece = await reader.read(); !piece.done; piece = await reader.read()) rest.push(new TextDecoder().decode(piece.value));
      expect(rest.join("")).toContain("workspace");
      expect(rest.join("")).not.toContain("secret");
    }
  } finally {
    vi.useRealTimers();
  }
});

it("while Dokploy doesn't answer, tells whoever was an owner before only how far a job is, until Dokploy is there again", async () => {
  vi.useFakeTimers();
  try {
    answer = { id: "owner", lastKnown: true };
    const reader = (await GET(new Request("http://switchyard.test/api/agent/live"))).body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    await read();
    publish({ type: "message", text: "private" } as never);
    publish({ type: "job", job: { id: "j" } } as never);
    expect(await read()).toBe('data: {"type":"job","job":{"id":"j"}}\n\n');
    await vi.advanceTimersByTimeAsync(31_000);
    // Its browser connects anew then, and hears everything.
    answer = { id: "owner" };
    await vi.advanceTimersByTimeAsync(31_000);
    for (let piece = await reader.read(); !piece.done; piece = await reader.read());
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
}, 5000);

it("ends at once for a page that left while its sign-in was looked at", async () => {
  vi.useFakeTimers();
  try {
    answer = { id: "owner" };
    const gone = new AbortController();
    const asked = GET(new Request("http://switchyard.test/api/agent/live", { signal: gone.signal }));
    gone.abort();
    const reader = (await asked).body!.getReader();
    for (let piece = await reader.read(); !piece.done; piece = await reader.read());
    // Nothing goes on asking who they are.
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
