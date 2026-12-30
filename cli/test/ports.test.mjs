import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import { listenErrorMeansFree, nextFreePort, portFree } from "../dist/lib.js";

function occupy() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "0.0.0.0", () => resolve(srv));
  });
}

test("portFree reflects a busy vs free port", async () => {
  const srv = await occupy();
  const port = srv.address().port;
  assert.equal(await portFree(port), false);
  await new Promise((r) => srv.close(r));
  assert.equal(await portFree(port), true);
});

for (const host of ["0.0.0.0", "127.0.0.1", "::", "::1"]) {
  test(`portFree notices a program that listens on ${host}`, async (t) => {
    const srv = net.createServer();
    const error = await new Promise((resolve) => srv.once("error", resolve).listen({ port: 0, host }, resolve));
    if (error) return t.skip(`This machine has no ${host}: ${error.code}`);
    t.after(() => srv.close());
    assert.equal(await portFree(srv.address().port), false);
  });
}

test("EAFNOSUPPORT and EADDRNOTAVAIL mean this computer has no such address", () => {
  assert.equal(listenErrorMeansFree("EAFNOSUPPORT"), true);
  assert.equal(listenErrorMeansFree("EADDRNOTAVAIL"), true);
  assert.equal(listenErrorMeansFree("EADDRINUSE"), false);
});

test("a port that only root may open isn't in use", () => {
  assert.equal(listenErrorMeansFree("EACCES", "linux"), true);
});

test("EACCES is not a free port on Windows and macOS", () => {
  assert.equal(listenErrorMeansFree("EACCES", "win32"), false);
  assert.equal(listenErrorMeansFree("EACCES", "darwin"), false);
});

test("nextFreePort skips the busy port", async () => {
  const srv = await occupy();
  const port = srv.address().port;
  try {
    const free = await nextFreePort(port);
    assert.notEqual(free, null);
    assert.ok(free > port);
    assert.ok(await nextFreePort(port, free) > free);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
