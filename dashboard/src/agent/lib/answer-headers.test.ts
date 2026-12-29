import { expect, it } from "vitest";
import config from "../../../next.config";

it("every answer keeps the dashboard out of other pages, and its address to itself", async () => {
  const [rule, ...more] = await config.headers!();
  expect(more).toEqual([]);
  expect(rule.source).toBe("/:path*");
  expect(Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]))).toEqual({
    // An app on another port of this computer could lay the dashboard under a page of its own, and let the owner click on "OK".
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    // Links to apps don't tell them under which name Switchyard was opened (lib/own-address.ts).
    "Referrer-Policy": "same-origin",
  });
  expect(config.poweredByHeader).toBe(false);
});
