import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const asset = name => readFileSync(new URL("../public/" + name, import.meta.url), "utf8");
const html = asset("index.html");
const js = asset("app.js");

test("the local UI has no inline handlers, external assets or HTML injection sinks", () => {
  assert.doesNotMatch(html, /\son\w+\s*=|(?:src|href)="(?!\/(?!\/)|#)/i);
  assert.doesNotMatch(asset("app.css"), /@import|url\(/i);
  assert.doesNotMatch(js, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|eval|document\.write)\b/);
});

test("app controls resolve to unique elements and each native dialog has a label and a close button", () => {
  const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of js.matchAll(/byId\("([^"]+)"\)/g)) {
    assert.ok(ids.includes(id), "Missing UI element " + id);
  }
  const dialogs = html.match(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/g);
  assert.equal(dialogs.length, 3);
  for (const dialog of dialogs) {
    const heading = dialog.match(/aria-labelledby="([^"]+)"/)?.[1];
    assert.ok(heading && dialog.includes('id="' + heading + '"'));
    assert.match(dialog, /<button\b[^>]*\bdata-close\b/);
  }
  assert.match(html, /role="status"/);
  assert.match(html, /role="alert"/);
});

test("download controls and destructive confirmation retain accessible context on narrow screens", () => {
  for (const format of ["CSV", "JSON"]) {
    const link = html.match(/<a\b[^>]*\bdownload\b[^>]*>/g).find(tag => tag.includes("audit." + format.toLowerCase()));
    assert.ok(link?.includes('aria-label="Download ' + format + ' audit report"'));
  }
  const warning = html.match(/<dialog id="replace"[^>]+aria-describedby="([^"]+)"/)?.[1];
  assert.ok(warning && html.includes('id="' + warning + '">This replaces every source'));
  assert.match(html, /<button data-close autofocus>Cancel<\/button>/);
  assert.match(js, /button\.setAttribute\("aria-describedby", kind\.id \+ " " \+ status\.id\)/);
});

test("a late explanation and a queued close event cannot affect the next entry", async () => {
  // Model the browser's queued close event. The first fetch deliberately
  // resolves after cancellation, as can happen when parsing a response.
  function element() {
    return {
      value: "", children: [],
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      showModal() { this.open = true; },
      querySelector: element, querySelectorAll: () => [], setAttribute() {}, reset() {},
    };
  }
  const nodes = new Map();
  function getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const requests = [];
  const fetch = async (path, { signal }) => {
    if (path === "/api/state") {
      return Response.json({ items: [], counts: {}, history: [], revision: 1 });
    }
    const { promise, resolve } = Promise.withResolvers();
    requests.push({ signal, finish: explanation => resolve(Response.json({ explanation, journal: [] })) });
    return promise;
  };
  const openEntry = await runInNewContext(`(async () => { ${js}\n return openEntry; })()`, {
    document: { ...element(), getElementById, createElement: element },
    fetch, AbortSignal, AbortController,
  });
  const item = { kind: "exact", severity: "low", status: "pending", bank: [], invoices: [], payouts: [] };
  openEntry({ ...item, id: "first" });
  const detail = getElementById("detail");
  detail.open = false;
  openEntry({ ...item, id: "second" });
  detail.onclose();
  assert.ok(requests[0].signal.aborted);
  assert.ok(!requests[1].signal.aborted);
  requests[1].finish("Current suggestion");
  requests[0].finish("Wrong suggestion");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getElementById("explanation").children.at(-1).textContent, "Current suggestion");
});
