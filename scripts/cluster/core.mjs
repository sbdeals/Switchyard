import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, mkdirSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism, freemem, totalmem } from "node:os";

export const UI_PORT = 49560, RPC_PORT = 49561, FORWARD_PORT = 49562;
export const bad = (status, message) => Object.assign(new Error(message), { status, publicMessage: message });
export function ensure(yes, message = "Invalid request.", status = 400) {
  if (!yes) throw bad(status, message);
}
export function same(a,b) {
  return typeof a === "string" && typeof b === "string" && a.length > 0 &&
    Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
export const makeSecret = () => randomBytes(32).toString("base64url");
export const isId = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function directory(path) {
  mkdirSync(path, {mode:0o700, recursive:true});
  ensure(lstatSync(path).isDirectory(), "Invalid storage.", 500);
  return path;
}
export function save(path, data) {
  const file = path + "." + randomUUID() + ".tmp";
  writeFileSync(file, JSON.stringify(data), {encoding:"utf8",mode:0o600,flag:"wx",flush:true});
  renameSync(file,path);
}
export function read(path, fallback) {
  try {
    ensure(lstatSync(path).isFile(), "Invalid local file.", 500);
    return JSON.parse(readFileSync(path, "utf8"));
  } catch(e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}
export function profile(root) {
  directory(root);
  const path = join(root,"device.json");
  const config = read(path,{});
  const name = config.name ?? ({win32:"Windows",darwin:"Mac"}[process.platform] ?? "Computer");
  const id = config.id ?? randomUUID();
  const key = config.key ?? makeSecret();
  const slots = config.slots ?? Math.min(4, Math.max(1,Math.floor(availableParallelism()/2)));
  const connectTo = config.connectTo || "";
  ensure(!connectTo || /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(connectTo), "Invalid SSH profile.");
  checkDevice({name, id, slots});
  ensure(/^[\w-]{43}$/.test(key), "Invalid session secret.");
  const prefs = { ...config, name, id, key, slots, connectTo };
  if (!config.key || !config.id) save(path,prefs);
  return prefs;
}
export function checkDevice(device) {
  ensure(isId(device?.id) && typeof device.name === "string" && device.name.trim() &&
    device.name.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(device.name) &&
    Number.isInteger(device.slots) && device.slots >= 1 && device.slots <= 16);
  return {id:device.id, name:device.name, slots:device.slots};
}
export function reading(device) {
  return { ...checkDevice(device), cpus:availableParallelism(), memoryBytes:totalmem(), freeBytes:freemem() };
}
export async function body(req, max=65536) {
  const parts=[]; let count=0;
  for await (const part of req) {
    count+=part.length;
    ensure(count<=max, "Request too large.", 413);
    parts.push(part);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"); } catch { throw bad(400, "Invalid request."); }
  ensure(data && typeof data === "object" && !Array.isArray(data));
  return data;
}
export function json(res, value={}, code=200) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(code, {"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"});
  res.end(JSON.stringify(value));
}
export function problem(res, error) {
  if (res.headersSent) return res.destroy();
  const code = Number.isInteger(error.status) && error.status>=400 && error.status<600 ? error.status : 500;
  json(res,{error:error.publicMessage ?? "That didn’t work. Check the connection and try again."},code);
}
