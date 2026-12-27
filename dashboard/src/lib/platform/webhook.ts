/** Only let a detached machine request reach the HMAC verifier. It must have
 * no ambient session or browser authority. This check does not authenticate it. */
export function isMachineWebhook(request: Request): boolean {
  const { headers } = request;
  if (request.method !== "POST" || headers.has("cookie") || headers.has("authorization") ||
      headers.has("origin") || headers.has("next-action") || headers.has("referer") ||
      [...headers.keys()].some(key => key.startsWith("sec-fetch-"))) return false;

  const url = new URL(request.url);
  return /^\/api\/workflows\/[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\/webhook$/.test(url.pathname)
    && /^\?scope=[\da-f]{64}$/.test(url.search)
    && headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json"
    && /^\d{10}$/.test(headers.get("x-switchyard-timestamp") ?? "")
    && /^sha256=[\da-f]{64}$/.test(headers.get("x-switchyard-signature") ?? "");
}
