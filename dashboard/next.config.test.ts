import type { IncomingMessage, ServerResponse } from "node:http";
import { blockCrossSiteDEV } from "next/dist/server/lib/router-utils/block-cross-site-dev";
import { expect, it, vi } from "vitest";
import config from "./next.config";

it.each(["localhost", "127.0.0.1", "[::1]"])("lets %s hydrate /devices on the local dev server", host => {
  const request = {
    url: "/_next/static/chunks/devices.js", headers: { origin: `http://${host}:3001` },
  } as IncomingMessage;
  expect(blockCrossSiteDEV(request, {} as ServerResponse, config.allowedDevOrigins, "localhost")).toBe(false);
});

it("still blocks third-party sites loading dev assets", () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const request = {
      url: "/_next/static/chunks/devices.js", headers: { origin: "http://127.0.0.1.example.test:3001" },
    } as IncomingMessage;
    const end = vi.fn();
    expect(blockCrossSiteDEV(request, { end } as unknown as ServerResponse, config.allowedDevOrigins, "localhost")).toBe(true);
    expect(end).toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});
