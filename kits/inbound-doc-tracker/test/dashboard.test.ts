import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { expect, it, vi } from "vitest";

const script = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const attack = '" onfocus="bad()"><img src=x onerror="bad()">&amp;';
const secret = "dashboard-test-token";
const now = "2026-01-01T00:00:00Z";

// Inspect parsed elements and attributes as well as the visible text. A
// correctly escaped payload must survive as literal text, including &amp;.
function visibleText(node: DefaultTreeAdapterTypes.Node): string {
  if ("value" in node) return node.value;
  if ("attrs" in node) {
    expect(node.tagName).not.toMatch(/^(img|script)$/);
    expect(node.attrs.filter(a => a.name.startsWith("on"))).toEqual([]);
  }
  return "childNodes" in node ? node.childNodes.map(visibleText).join("") : "";
}

const doc = {
  id: "123", source: "email", status: "missing_info", receivedAt: now,
  sender: "sender" + attack, subject: "subject" + attack, body: "body" + attack,
  attachments: [{ filename: "file" + attack, size: 1 }],
  classification: {
    documentType: "Invoice", clientName: "client" + attack, requestedAction: "action" + attack,
    summary: "summary" + attack, missingItems: ["missing" + attack], confidence: 0.5,
  },
};
const replies: Record<string, unknown> = {
  "/api/status": { aiMode: "fallback", storageMode: "memory", queueDepth: 0 },
  "/api/stats": { pipeline: {}, activeAlerts: 1 },
  "/api/documents?": { documents: [doc] },
  "/api/documents/123?metadataOnly=true": {
    document: doc,
    events: [{ status: doc.status, message: "event" + attack, createdAt: now }],
    alerts: [{ id: attack, message: "alert" + attack, createdAt: now }],
  },
};

class Element {
  add() {}
  value = "";
  textContent = "";
  innerHTML = "";
  hidden = true;
  open = false;
  dataset: { id?: string } = {};
  classList = { add() {}, remove() {} };
  addEventListener() {}
  contains() { return false; }
  reset() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  onsubmit!: (event: { preventDefault(): void }) => Promise<void>;
}

function dashboard() {
  const nodes: Record<string, Element> = {};
  const $ = (selector: string) => nodes[selector] ??= new Element();
  const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
  const fetch = vi.fn(async (path: string, _options: RequestInit) => Response.json(replies[path]));
  runInNewContext(script, {
    document: { querySelector: $, querySelectorAll: () => [], addEventListener() {}, body: {} },
    sessionStorage: storage, localStorage: storage, fetch, setInterval() {}, AbortSignal, URLSearchParams, Option: class {},
  });
  async function signIn(value: string) {
    $("#token").value = value;
    await $("#auth").onsubmit({ preventDefault() {} });
    expect($("#token").value).toBe("");
  }
  return { $, signIn, fetch, storage };
}

it("keeps sign-in credentials in memory and requests authenticated status without redirects", async () => {
  const { $, signIn, fetch, storage } = dashboard();
  await signIn("bad\nheader");
  expect(fetch).not.toHaveBeenCalled();
  await signIn(secret);
  expect($("main").hidden).toBe(false);
  expect(storage.removeItem).toHaveBeenCalledWith("switchyard.tracker");
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([path]) => path)).toContain("/api/status");
  for (const [path, options] of fetch.mock.calls) {
    expect(path).toMatch(/^\/api\//);
    expect(path).not.toContain(secret);
    expect(options).toMatchObject({
      mode: "same-origin", redirect: "error", credentials: "omit",
      headers: { Authorization: "Bearer " + secret },
    });
  }
});

it("renders document, client, classification, alert and timeline data as text", async () => {
  const { $, signIn } = dashboard();
  $("#detail").open = true;
  $("#detail").dataset.id = doc.id;
  await signIn(secret);
  const rows = visibleText(parseFragment($("#documents").innerHTML));
  for (const label of ["subject", "sender", "client"]) expect(rows).toContain(label + attack);
  const detail = visibleText(parseFragment($("#flow").innerHTML));
  for (const label of ["subject", "sender", "client", "body", "file", "action", "summary", "missing", "event", "alert"]) {
    expect(detail).toContain(label + attack);
  }
});
