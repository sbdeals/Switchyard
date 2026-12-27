import type { RelayReply } from "@/lib/devices/types";

// Runs ONLY in an opaque-origin sandbox. App bytes never enter the dashboard
// DOM, cookie jar or JS environment. Resolve links against a synthetic origin,
// then relay only relative paths. Never put untrusted values into script text.
const adapter = String.raw`
const base = new URL(decodeURIComponent(document.currentScript.dataset.path), "https://app.invalid/");
function local(input) {
  const url = new URL(input, base);
  if (url.origin !== base.origin || url.username || url.password) throw new TypeError("Use an app-relative URL.");
  return url;
}
const channel = new MessageChannel();
const calls = new Map();
let sequence = 0;
parent.postMessage("app-ready", "*", [channel.port2]);
channel.port1.onmessage = ({data}) => {
  const finish = calls.get(data.id);
  calls.delete(data.id);
  if (finish) finish(data);
};
async function relay(input, options, navigate) {
  const request = new Request(input instanceof Request ? input : local(input), options);
  const url = local(request.url);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > 65536) throw new TypeError("Request too large.");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const id = ++sequence;
  const result = await new Promise(resolve => {
    calls.set(id, resolve);
    channel.port1.postMessage({id, navigate, path: url.pathname + url.search, method: request.method,
      contentType: request.headers.get("content-type") || undefined, body: btoa(binary)});
  });
  if (!result.reply) throw new TypeError("App unavailable.");
  const {body, status, headers} = result.reply;
  return new Response(body ? Uint8Array.from(atob(body), c => c.charCodeAt(0)) : null, {status, headers});
}
window.fetch = (input, options) => relay(input, options, false);
document.addEventListener("click", event => {
  const link = event.target.closest("a[href]");
  if (!link || event.defaultPrevented || link.getAttribute("href").startsWith("#")) return;
  event.preventDefault();
  relay(link.getAttribute("href"), {}, true);
});
document.addEventListener("submit", event => {
  if (event.defaultPrevented) return;
  event.preventDefault();
  const form = event.target;
  const url = local(form.getAttribute("action") || base);
  const fields = new FormData(form, event.submitter);
  const options = {method: form.method};
  if (form.method === "post")
    options.body = form.enctype === "multipart/form-data" ? fields : new URLSearchParams(fields);
  else url.search = new URLSearchParams(fields);
  relay(url, options, true);
});
`;

const policy = "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline' data:; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";

export function appDocument(path: string, reply: RelayReply) {
  const type = reply.headers["content-type"]?.split(";")[0].toLowerCase() ?? "";
  const head = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
    '<script data-path="' + encodeURIComponent(path) + '">(()=>{' + adapter + '})()</script>';
  if (/^image\/(png|gif|webp|jpeg|avif)$/.test(type)) return head + '<img alt="" src="data:' + type + ';base64,' + reply.body + '">';
  const text = new TextDecoder().decode(Uint8Array.from(atob(reply.body), c => c.charCodeAt(0)));
  if (type === "text/html") return head + text;
  return head + '<body style="background:white"><pre style="white-space:pre-wrap">' +
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;") + "</pre>";
}
