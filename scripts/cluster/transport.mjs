// One TLS connection per RPC over the companion's existing loopback tunnel.
// The application owns its allowlist and the two-sided first pairing approval.
import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { connect as dial, createServer as listen } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect } from "node:tls";
import { promisify } from "node:util";

const run = promisify(execFile);
const host = "127.0.0.1";
const windows = process.platform === "win32";
const hidden = { windowsHide: true, timeout: 30_000 };
const minVersion = "TLSv1.3";
const pin = /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/;
const openssl = windows ? join(process.env.ProgramFiles, "Git", "usr", "bin", "openssl.exe") : "/usr/bin/openssl";

async function directory(dir) {
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error("Expected a private companion directory.");
  if (!windows && (info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

// Node chmod on Windows does not restrict other accounts. Set the inheritable
// ACL on our new, empty staging directory before OpenSSL creates any files.
async function restrictWindows(dir) {
  const system = join(process.env.SystemRoot, "System32");
  const { stdout } = await run(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], hidden);
  const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw new Error("Could not identify the companion account.");
  await run(join(system, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], hidden);
}

async function issue(root, dir) {
  const temp = await mkdtemp(join(root, ".identity-"));
  try {
    if (windows) await restrictWindows(temp);
    // A file also works on macOS LibreSSL, which lacks req -addext.
    await writeFile(join(temp, "request.cnf"), [
      "[req]", "distinguished_name=subject", "prompt=no", "x509_extensions=extensions",
      "[subject]", "CN=localhost", "[extensions]", "basicConstraints=critical,CA:FALSE",
      "subjectAltName=DNS:localhost,IP:127.0.0.1", "extendedKeyUsage=serverAuth,clientAuth", "",
    ].join("\n"), { mode: 0o600 });
    await run(openssl, ["req", "-config", "request.cnf", "-newkey", "rsa:2048", "-nodes",
      "-x509", "-days", "3650", "-sha256", "-out", "cert.pem", "-keyout", "key.pem"], { ...hidden, cwd: temp });
    await chmod(join(temp, "key.pem"), 0o600);
    await rm(join(temp, "request.cnf"));
    // Publish the pair together. A concurrent startup may have won the race.
    try { await rename(temp, dir); }
    catch (error) { if (!(await lstat(dir).catch(() => null))?.isDirectory()) throw error; }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** root is the companion's dedicated, per-user state directory. Never rotate a damaged identity silently. */
export async function identity(root) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await directory(root);
  const dir = join(root, "identity");
  try { await directory(dir); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    await issue(root, dir);
    await directory(dir);
  }
  const pem = async (file) => {
    const path = join(dir, file);
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular companion identity file.");
    if (!windows && file === "key.pem" && (info.mode & 0o777) !== 0o600) await chmod(path, 0o600);
    return readFile(path, "utf8");
  };
  const [cert, key] = await Promise.all([pem("cert.pem"), pem("key.pem")]);
  const certificate = new X509Certificate(cert);
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error("Companion certificate and key do not match.");
  return { cert, key, fingerprint: certificate.fingerprint256 };
}

function checkPort(port, allowZero = false) {
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) throw new Error("Invalid companion port.");
}

function credentials(cert, key) {
  if (!cert || !key) throw new Error("A companion certificate and private key are required.");
  return { cert, key, minVersion, rejectUnauthorized: true };
}

// Only a public certificate crosses the SSH socket before TLS. Serialize the
// single leaf as DER, never the contents of a caller-supplied PEM file.
const prefix = Buffer.from("SY2");
const header = prefix.length + 2;
const limit = 4096;
function announcement(cert) {
  const { raw } = new X509Certificate(cert);
  if (raw.length > limit) throw new Error("Companion certificate too large.");
  const frame = Buffer.alloc(header);
  prefix.copy(frame);
  frame.writeUInt16BE(raw.length, prefix.length);
  return Buffer.concat([frame, raw]);
}

// This is a candidate trust anchor for one handshake, never an authorization
// decision. The application still checks the paired pin on every request.
async function candidate(socket, signal) {
  const bytes = await new Promise((resolve, reject) => {
    let size;
    function finish(error, value) {
      socket.off("readable", read).off("end", closed).off("close", closed).off("error", finish);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    }
    function closed() { finish(new Error("Companion closed during certificate exchange.")); }
    function abort() { finish(signal.reason); }
    function read() {
      if (!size) {
        const frame = socket.read(header);
        if (!frame) return;
        if (frame.length !== header || !frame.subarray(0, prefix.length).equals(prefix)) {
          return finish(new Error("Invalid companion certificate frame."));
        }
        size = frame.readUInt16BE(prefix.length);
        if (!size || size > limit) return finish(new Error("Invalid companion certificate size."));
      }
      const data = socket.read(size);
      if (data) finish(data.length === size ? null : new Error("Truncated certificate."), data);
    }
    socket.on("readable", read).once("end", closed).once("close", closed).once("error", finish);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  const peer = new X509Certificate(bytes);
  if (!peer.raw.equals(bytes) || peer.ca || !peer.checkIP(host) ||
      peer.issuer !== peer.subject || !peer.verify(peer.publicKey)) {
    throw new Error("Expected a self-signed companion certificate.");
  }
  return peer;
}

/** Each connection uses an isolated CA list. No peer can change another connection's trust. */
export async function serveRpc({ cert, key }, port, handler) {
  checkPort(port, true);
  const local = credentials(cert, key), frame = announcement(cert);
  const sockets = new Set();
  async function handle(req, res) {
    const fingerprint = req.socket.getPeerX509Certificate()?.fingerprint256;
    if (!req.socket.authorized || !fingerprint) return req.socket.destroy();
    res.shouldKeepAlive = false;
    try { await handler(req, res, fingerprint); }
    catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end("Companion request failed.");
      else res.destroy();
    }
  }
  const server = listen(async raw => {
    sockets.add(raw);
    raw.once("close", () => sockets.delete(raw));
    try {
      const peer = await candidate(raw, AbortSignal.timeout(10_000));
      // This HTTPS server handles one accepted socket without a separate
      // listening port. Enforce the HTTP deadlines here because Node starts
      // its connection tracking on the server's own listening event.
      let headersTimer;
      const https = createServer({
        ...local, ca: peer.toString(), requestCert: true, handshakeTimeout: 10_000,
      }, (req, res) => {
        clearTimeout(headersTimer);
        const deadline = setTimeout(() => req.destroy(), 12 * 60 * 60_000).unref();
        req.once("close", () => clearTimeout(deadline));
        return handle(req, res);
      });
      https.maxRequestsPerSocket = 1;
      https.prependListener("secureConnection", socket => {
        if (!socket.authorized || socket.getPeerX509Certificate()?.fingerprint256 !== peer.fingerprint256) {
          return socket.destroy();
        }
        sockets.delete(raw);
        sockets.add(socket);
        headersTimer = setTimeout(() => socket.destroy(), 30_000).unref();
        socket.once("close", () => { clearTimeout(headersTimer); sockets.delete(socket); });
        server.emit("secureConnection", socket);
      });
      raw.write(frame);
      https.emit("connection", raw);
    } catch { raw.destroy(); }
  });
  server.closeAllConnections = () => { for (const socket of sockets) socket.destroy(); };
  server.listen({ host, port });
  await once(server, "listening");
  return server;
}

/** An unpinned request is exclusively for a pairing code over the verified SSH tunnel. */
export async function rpc({ cert, key }, port, expectedFingerprint, path, options = {}) {
  checkPort(port);
  if (typeof path !== "string" || !/^\/(?!\/)[!-~]*$/.test(path)) throw new Error("Invalid companion path.");
  if (expectedFingerprint === null ? path !== "/pair/request" :
      typeof expectedFingerprint !== "string" || !pin.test(expectedFingerprint)) {
    throw new Error("A pinned companion fingerprint is required.");
  }
  const { body, method = body == null ? "GET" : "POST", timeoutMs } = options;
  const stream = body instanceof Readable || body instanceof ReadableStream;
  if (!stream && body != null && typeof body !== "string" && !(body instanceof Uint8Array)) {
    throw new TypeError("Expected text, bytes or a readable stream.");
  }
  const headers = Object.fromEntries(new Headers(options.headers));
  const signal = timeoutMs == null ? options.signal :
    AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]);
  signal?.throwIfAborted();
  // Pin the exact TLS socket before creating the HTTP request. No payload,
  // headers, pooled socket, redirect, DNS lookup or ambient proxy before trust.
  const local = credentials(cert, key), frame = announcement(cert);
  let socket = dial({ host, port });
  // createReadStream opens its file immediately and can fail while waiting
  // for TLS, before pipeline takes ownership of the readable.
  const failed = error => socket.destroy(error);
  if (body instanceof Readable) body.once("error", failed);
  try {
    const handshake = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    socket.write(frame);
    const anchor = await candidate(socket, handshake);
    if (expectedFingerprint !== null && anchor.fingerprint256 !== expectedFingerprint) {
      throw new Error("Companion certificate fingerprint mismatch.");
    }
    handshake.throwIfAborted();
    socket = connect({ host, socket, ...local, ca: anchor.toString() });
    await once(socket, "secureConnect", { signal: handshake });
    const peer = socket.getPeerX509Certificate()?.fingerprint256;
    if (!socket.authorized || peer !== anchor.fingerprint256) {
      throw new Error("Companion certificate fingerprint mismatch.");
    }
    signal?.throwIfAborted();
    const req = request({ host, port, path, method, headers, signal, createConnection: () => socket });
    const response = once(req, "response");
    if (body instanceof Readable) body.off("error", failed);
    if (stream) void pipeline(body, req, { signal }).catch(error => req.destroy(error));
    else req.end(body);
    const [reply] = await response;
    const status = reply.statusCode;
    if (status >= 300 && status < 400) throw new Error("Companion redirects are disabled.");
    const empty = req.method === "HEAD" || status === 204 || status === 205;
    if (empty) reply.resume();
    const bytes = empty ? null : Readable.toWeb(reply, {
      strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength },
    });
    const result = new Response(bytes, { status, headers: reply.headers });
    Object.defineProperty(result, "peerFingerprint", { value: peer, enumerable: true });
    return result;
  } catch (error) {
    socket.destroy();
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (body instanceof Readable) body.off("error", failed);
  }
}
