import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { rootCertificates } from "node:tls";
import { expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ connect: vi.fn(), request: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("node:https", () => ({ request: transport.request }));
vi.mock("node:tls", async (original) => ({ ...await original<typeof import("node:tls")>(), connect: transport.connect }));

import { domainStatusNetwork } from "./domain-status-network";

const host = "shop.example.com";
const addresses = ["8.8.8.8"];
const untrusted = Object.assign(new Error("Untrusted certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

it("refuses the HTTPS probe on certificate failure without falling back to GET", async () => {
  const req = new EventEmitter();
  transport.request.mockReturnValueOnce(Object.assign(req, { end() { req.emit("error", untrusted); } }));
  await expect(domainStatusNetwork.reach(host, true, "/", addresses, 500)).rejects.toBe(untrusted);
  expect(transport.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    hostname: addresses[0], servername: host, method: "HEAD", rejectUnauthorized: true,
  }), expect.any(Function));
});

it("records the rejected leaf without authorizing the connection", async () => {
  // A public root certificate supplies a real, self-signed DER fixture. No network or key needed.
  const cert = new X509Certificate(rootCertificates[0]).toLegacyObject();
  const socket = Object.assign(new EventEmitter(), { getPeerCertificate: () => cert, destroy: vi.fn() });
  socket.once("secure", () => socket.emit("error", untrusted));
  transport.connect.mockReturnValueOnce(socket);
  const result = domainStatusNetwork.certificate(host, addresses, 500);
  expect(transport.connect).toHaveBeenCalledWith(expect.objectContaining({
    host: addresses[0], servername: host, rejectUnauthorized: true,
  }));
  socket.emit("secure");
  await expect(result).resolves.toMatchObject({
    selfSigned: true, authorized: false, hostnameMatch: false, validTo: new Date(cert.valid_to).toISOString(),
  });
  expect(socket.destroy).toHaveBeenCalled();
});

it("preserves TLS failures if no certificate could be captured", async () => {
  const socket = new EventEmitter();
  transport.connect.mockReturnValueOnce(socket);
  const result = domainStatusNetwork.certificate(host, addresses, 500);
  socket.emit("error", untrusted);
  await expect(result).rejects.toBe(untrusted);
});
