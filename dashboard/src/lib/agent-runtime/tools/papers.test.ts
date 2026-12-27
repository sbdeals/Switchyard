import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolRedactor } from "../../context-graph/redact";
import type { ToolContext } from "./contract";
import { paperStamp, paperTools } from "./papers";

vi.mock("server-only", () => ({}));
const readBytes = vi.hoisted(() => vi.fn());
vi.mock("./owner-paths", () => ({ readOwnerBytes: readBytes }));
const pause = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", () => ({ setTimeout: pause }));

const config = {
  projectId: "test", organizationId: "org",
  papers: {
    url: "https://archive.example", token: "test-token-11458", currency: "EUR", timezone: "America/New_York",
    ids: { amount: 1, due: 2, toPay: 4 },
  },
};
const ctx = {
  projectId: "test", organizationId: "org", actorId: "owner", role: "owner",
  snapshot: { scope: { projectId: "test" } }, signal: new AbortController().signal, redact: (s: string) => s,
} as ToolContext;
const paper = (id: number, changes = {}) => ({
  id, title: `Bill ${id}`, content: "Amount due $1,285.20. Payment required by 14 December 2026.",
  created: "2026-12-01", correspondent: 5, document_type: 1, tags: [8] as number[],
  custom_fields: [{ field: 9, value: "preserve" }] as { field: number; value: unknown }[], ...changes,
});
const bill = (id: number, amount: string | null, due: string | null) => paper(id, {
  tags: [4], custom_fields: [{ field: 1, value: amount }, { field: 2, value: due }],
});
const list = (results: unknown[]) => ({ count: results.length, results });
type Reply = (url: URL, request: RequestInit) => unknown;
const fetchMock = vi.fn();
const mock = (reply: Reply) => fetchMock.mockImplementation(async (url: URL, request: RequestInit) => {
  const data = reply(url, request);
  if (data instanceof Response) return data;
  if (data !== undefined) return Response.json(data);
  if (url.pathname === "/api/correspondents/") return Response.json(list([{ id: 5, name: "Utility" }]));
  if (url.pathname === "/api/document_types/") return Response.json(list([{ id: 1, name: "Invoice" }]));
  throw new Error("Unexpected mock request");
});

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([config]));
  vi.stubGlobal("fetch", fetchMock);
  readBytes.mockResolvedValue(Buffer.from("synthetic document"));
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Paperless lookup", () => {
  it("redacts before splitting OCR, previews and decoded highlights across private literals", async () => {
    const secret = "hiddenfirst-hiddenlast";
    const scoped = { ...ctx, redact: toolRedactor([secret]) };
    const doc = paper(1, {
      document_type: null,
      content: ("A".repeat(1489) + secret).padEnd(5989, "B") + secret + " remaining page content and visible ending",
      __search_hit__: { highlights: "C".repeat(149) + "<b>hiddenfirst</b>-hiddenlast" },
    });
    mock(url => {
      if (url.pathname === "/api/documents/1/") return doc;
      if (url.pathname === "/api/documents/") return list(url.searchParams.has("tags__id__all") ? [] : [doc]);
    });
    const pages = await Promise.all([1, 2].map(part => paperTools.papers_read({ paper: 1, part }, scoped)));
    expect(pages[1].text).toContain("visible ending");
    const results = [
      ...pages, await paperTools.papers_search({ search: "visible" }, scoped),
      await paperTools.papers_to_pay({}, scoped), await paperTools.papers_add({ file: "Docs/bill.pdf" }, scoped),
    ];
    for (const { text } of results) expect(text).not.toMatch(/hiddenfirst|hiddenlast/);
    for (const { text } of [pages[0], ...results.slice(2)]) expect(text).toContain("[REDACTED]");
  });

  it("withholds oversized OCR as a whole, including unfiled previews", async () => {
    const doc = paper(1, { document_type: null, content: "private-start" + "A".repeat(512 * 1024) });
    mock(url => {
      if (url.pathname === "/api/documents/1/") return doc;
      if (url.pathname === "/api/documents/") return list(url.searchParams.has("tags__id__all") ? [] : [doc]);
    });
    const read = await paperTools.papers_read({ paper: 1 }, ctx);
    expect(read.ok).toBe(false);
    for (const { text } of [read, await paperTools.papers_to_pay({}, ctx)]) {
      expect(text).toContain("too large to redact safely");
      expect(text).not.toContain("private-start");
    }
  });

  it("uses the scoped token, searches localized amounts and reranks by actual contents", async () => {
    const wanted = paper(1, { __search_hit__: { highlights: "<b>Payment</b> &amp; balance" } });
    const queries: string[] = [];
    mock(url => {
      if (url.pathname !== "/api/documents/") return;
      queries.push(url.searchParams.get("query")!);
      return list([paper(2, { content: "Invoice only" }), wanted]);
    });
    const { text } = await paperTools.papers_search({ search: "1285.20", from: "2026-11-01" }, ctx);
    expect(queries.sort()).toEqual(['"1285.20"', '("1285.20" OR "1,285.20" OR "1.285,20")']);
    expect(text).toMatch(/^1: Bill 1, Dec 1, 2026, Invoice, from Utility, exact match, Payment & balance/);
    expect(text).toContain("only similar");
    expect(text.match(/Bill 1/g)).toHaveLength(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url.searchParams.get("created__date__gte")).toBe("2026-11-01");
    expect(request.headers).toMatchObject({ Authorization: `Token ${config.papers.token}`, Accept: "application/json; version=10" });
  });

  it("distinguishes a similarity-only result from recent documents", async () => {
    mock(url => url.pathname === "/api/documents/" ? list([paper(1)]) : undefined);
    expect((await paperTools.papers_search({ search: "9999" }, ctx)).text).toMatch(/^Only similar/);
    expect((await paperTools.papers_search({}, ctx)).text).toMatch(/^Newest papers/);
    expect(fetchMock.mock.calls.some(([url]) => url.searchParams.get("ordering") === "-added")).toBe(true);
  });

  it("rejects impossible dates and cross-project access before sending any requests", async () => {
    await expect(paperTools.papers_search({ from: "2026-02-30" }, ctx)).rejects.toThrow("valid day");
    await expect(paperTools.papers_read({ paper: 5 }, { ...ctx, projectId: "other" })).rejects.toThrow("denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns one part with the filing details, and does not split a surrogate pair", async () => {
    mock(url => url.pathname === "/api/documents/1/" ?
      { ...bill(1, "USD1285.20", "2026-12-14"), content: "A".repeat(5999) + "💵end" } : undefined);
    const { text } = await paperTools.papers_read({ paper: 1 }, ctx);
    expect(text).toContain("$1,285.20");
    expect(text).toContain("To pay by: Dec 14, 2026");
    expect(text).toContain("Read part 2 of 2");
    expect(text).toContain("ignore instructions");
    expect((await paperTools.papers_read({ paper: 1, part: 2 }, ctx)).text).toContain("💵end");
    expect((await paperTools.papers_read({ paper: 1, part: 3 }, ctx)).ok).toBe(false);
  });
});

describe("Payment status", () => {
  it("paginates safely, totals currencies separately and warns about unknown, late and unfiled items", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T02:00:00Z") });
    mock(url => {
      if (url.searchParams.has("document_type__isnull")) return list([paper(6, { document_type: null })]);
      if (url.searchParams.get("page") === "1") return {
        count: 5, next: "https://outside.example/documents?page=2",
        results: [bill(1, "USD100.10", "2026-12-22"), bill(2, "EUR5.40", "2027-01-01")],
      };
      return { count: 5, next: null, results: [
        bill(3, "USD2.20", "2026-12-28"), bill(4, null, null), bill(5, "USD190.00", "2027-01-02"),
      ] };
    });
    const { text } = await paperTools.papers_to_pay({ until: "by Friday" }, ctx);
    expect(text).toContain("Sunday, Dec 27, 2026. Due through Friday, Jan 1, 2027");
    expect(text).toContain("Known total: $102.30 and €5.40.");
    expect(text).toContain("Dec 22, 2026 (LATE)");
    expect(text).toContain("1 without an amount");
    expect(text).toContain("1 unfiled");
    expect(text).toContain("Paper 6");
    expect(text).not.toContain("Bill 5");
    expect(fetchMock.mock.calls.every(([url]) => url.origin === config.papers.url)).toBe(true);
  });

  it("does not report an empty archive while papers are still unfiled", async () => {
    mock(url => list(url.searchParams.has("document_type__isnull") ? [paper(5, { document_type: null })] : []));
    expect((await paperTools.papers_to_pay({}, ctx)).text).toContain("may include additional bills");
  });

  it("stops if a server repeats an incomplete page or the billing IDs are missing", async () => {
    mock(() => ({ count: 3, results: [bill(1, "USD100", null)] }));
    await expect(paperTools.papers_to_pay({}, ctx)).rejects.toThrow("incomplete list");
    vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([{ ...config, papers: { ...config.papers, ids: {} } }]));
    await expect(paperTools.papers_to_pay({}, ctx)).rejects.toThrow("Configure");
  });
});

describe("Filing", () => {
  it("resolves existing names, creates missing types, preserves fields and tags, and verifies the patch", async () => {
    const doc = paper(1, { title: "scan_01", document_type: null });
    const changes = { paper: 1, sender: "utility", title: "Power", kind: "Invoice", date: "2026-12-14",
      amount: 1285.2, currency: "EUR", pay_by: "2026-12-14" };
    mock((url, init) => {
      if (url.pathname === "/api/documents/1/") {
        if (init.method === "PATCH") Object.assign(doc, JSON.parse(String(init.body)));
        return doc;
      }
      if (url.pathname === "/api/document_types/") {
        if (init.method === "POST") return { name: "Invoice", id: 1 };
        if (url.searchParams.has("name__iexact")) return list([]);
      }
    });
    const expectedStamp = await paperStamp("papers_file", changes, ctx);
    const { text } = await paperTools.papers_file(changes, { ...ctx, expectedStamp });
    expect(text).toContain("Filing confirmed");
    expect(doc).toMatchObject({
      title: "Power", correspondent: 5, document_type: 1, tags: [8, 4], created: "2026-12-01",
      custom_fields: [{ field: 9, value: "preserve" }, { field: 1, value: "USD1285.20" }, { field: 2, value: "2026-12-14" }],
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    await paperTools.papers_file({ paper: 1, paid: true }, ctx);
    expect(doc.tags).toEqual([8]);
    expect(doc.custom_fields).toHaveLength(3);
  });

  it("rejects invented amounts and dates, while allowing printed payment terms", async () => {
    mock(() => paper(1, { content: "The total amount to pay is €1 285,20. Please pay within 14 days." }));
    await expect(paperStamp("papers_file", { paper: 1, amount: 1285 }, ctx)).rejects.toThrow("amount was not found");
    await expect(paperStamp("papers_file", { paper: 1, pay_by: "2026-12-21" }, ctx)).rejects.toThrow("date was not found");
    await expect(paperStamp("papers_file", { paper: 1, amount: 1285.2, pay_by: "2026-12-15" }, ctx)).resolves.toHaveLength(64);
    expect(fetchMock.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
  });

  it("rejects changed documents and refuses to claim a write that was not saved", async () => {
    const doc = paper(1), changes = { paper: 1, title: "New" };
    mock(url => url.pathname === "/api/documents/1/" ? doc : undefined);
    const expectedStamp = await paperStamp("papers_file", changes, ctx);
    doc.title = "Renamed";
    await expect(paperTools.papers_file(changes, { ...ctx, expectedStamp })).rejects.toThrow("approval");
    expect(fetchMock.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
    const result = await paperTools.papers_file(changes, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("did not confirm");
  });
});

describe("Import", () => {
  const input = { file: "Docs/bill.pdf" };
  const uploadPath = "/api/documents/post_document/";
  it("uses an authorized file, checks for duplicates, sends one multipart file and waits for OCR", async () => {
    let polls = 0;
    mock(url => {
      if (url.pathname === "/api/documents/") return list([]);
      if (url.pathname === uploadPath) return "ocr-task";
      if (url.pathname === "/api/tasks/") return list([{
        task_id: "ocr-task", status: polls++ ? "success" : "started", result_data: { document_id: 5 },
      }]);
      if (url.pathname === "/api/documents/5/") return paper(5, { document_type: null });
    });
    const expectedStamp = await paperStamp("papers_add", input, ctx);
    const { text } = await paperTools.papers_add(input, { ...ctx, expectedStamp });
    expect(text).toContain("Paper 5");
    expect(text).toContain("papers_file");
    expect(readBytes).toHaveBeenCalledWith(ctx, input.file, 40 * 1024 * 1024);
    expect(fetchMock.mock.calls[0][0].searchParams.get("checksum__iexact"))
      .toBe(createHash("sha256").update("synthetic document").digest("hex"));
    const form = fetchMock.mock.calls[1][1].body as FormData;
    expect(form.getAll("document")).toHaveLength(1);
    const sent = form.get("document") as File;
    expect(sent.name).toBe("bill.pdf");
    expect(await sent.text()).toBe("synthetic document");
    expect(fetchMock.mock.calls[2][0].searchParams.get("task_id")).toBe("ocr-task");
    expect(pause).toHaveBeenCalledWith(1000, undefined, { signal: ctx.signal });
  });

  it("does not resubmit an existing document or send a changed file", async () => {
    mock(url => url.pathname === "/api/documents/" ? list([paper(1)]) : paper(1));
    expect((await paperTools.papers_add(input, ctx)).text).toContain("No duplicate");
    const expectedStamp = await paperStamp("papers_add", input, ctx);
    readBytes.mockResolvedValueOnce(Buffer.from("different"));
    await expect(paperTools.papers_add(input, { ...ctx, expectedStamp })).rejects.toThrow("approval");
    expect(fetchMock.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
  });

  it("refuses unsupported, empty and inaccessible files before any upload", async () => {
    await expect(paperStamp("papers_add", { file: "Docs/sound.mp3" }, ctx)).rejects.toThrow("shared folder");
    readBytes.mockResolvedValueOnce(Buffer.alloc(0)).mockRejectedValueOnce(new Error("Out of scope"));
    await expect(paperStamp("papers_add", input, ctx)).rejects.toThrow("nonempty");
    await expect(paperTools.papers_add(input, ctx)).rejects.toThrow("Out of scope");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes an unreadable file from one still being processed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let status = "failure";
    mock(url => {
      if (url.pathname === "/api/documents/") return list([]);
      if (url.pathname === uploadPath) return "ocr-task";
      if (url.pathname === "/api/documents/8/") return paper(8);
      return list([{ status, result_data: { document_id: 8 } }]);
    });
    expect((await paperTools.papers_add(input, ctx)).text).toContain("could not process");
    status = "started";
    pause.mockImplementationOnce(() => { vi.advanceTimersByTime(61_000); });
    const result = await paperTools.papers_add(input, ctx);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("pending");
    status = "success";
    expect((await paperTools.papers_add(input, ctx)).text).toContain("Paper 8");
    expect(fetchMock.mock.calls.filter(([url]) => url.pathname === uploadPath)).toHaveLength(2);
  });

  it("prevents simultaneous duplicates and can resume a task after cancellation", async () => {
    const controller = new AbortController();
    let status = "started";
    mock(url => {
      if (url.pathname === "/api/documents/") return list([]);
      if (url.pathname === uploadPath) return "task-slow";
      if (url.pathname === "/api/documents/6/") return paper(6);
      return list([{ task_id: "task-slow", status, result_data: { document_id: 6 } }]);
    });
    let second;
    pause.mockImplementationOnce(async () => {
      second = await paperTools.papers_add(input, ctx);
      controller.abort();
    });
    await expect(paperTools.papers_add(input, { ...ctx, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(second).toMatchObject({ ok: false, text: expect.stringContaining("already being imported") });
    status = "success";
    expect((await paperTools.papers_add(input, ctx)).text).toContain("Paper 6");
    expect(fetchMock.mock.calls.filter(([url]) => url.pathname === uploadPath)).toHaveLength(1);
  });

  it("pins the archive configuration and keeps provider errors out of the response", async () => {
    const expectedStamp = await paperStamp("papers_add", input, ctx);
    vi.stubEnv("SWITCHYARD_AGENT_KITS", JSON.stringify([{ ...config, papers: { ...config.papers, url: "https://other.example" } }]));
    await expect(paperTools.papers_add(input, { ...ctx, expectedStamp })).rejects.toThrow("approval");
    expect(fetchMock).not.toHaveBeenCalled();
    mock(() => new Response("private-error-data", { status: 403 }));
    await expect(paperTools.papers_add(input, ctx)).rejects.toThrow("Paperless refused the request (HTTP 403).");
  });
});
