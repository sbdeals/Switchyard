import { describe, expect, it } from "vitest";
import { appDocument, canRetryAppRead } from "./app-document";

describe("private device viewer", () => {
  it("never replays an ambiguous GET or a submitted form", async () => {
    const waiting = () => Response.json({ code: "not_dispatched" }, { status: 503 });
    expect(await canRetryAppRead("GET", waiting())).toBe(true);
    expect(await canRetryAppRead("POST", waiting())).toBe(false);
    expect(await canRetryAppRead("GET", new Response("upstream timeout", { status: 503 }))).toBe(false);
    expect(await canRetryAppRead("GET", Response.json({}, { status: 429 }))).toBe(false);
    expect(await canRetryAppRead("GET", Response.json({ code: "not_dispatched" }, { status: 504 }))).toBe(false);
  });

  it("escapes plain text and keeps paths out of script and policy text", () => {
    const payload = '<script src="/private"></script>';
    const markup = appDocument('/"><script>alert(1)</script>', {
      status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(payload).toString("base64"),
    });
    expect(markup).not.toContain(payload);
    expect(markup).not.toContain("<script>alert");
    expect(markup).toContain("&lt;script");
    expect(markup).toContain("default-src 'none'");
    expect(markup).toContain("form-action 'none'");
  });
});
