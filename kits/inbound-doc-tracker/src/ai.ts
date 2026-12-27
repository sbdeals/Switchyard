import { destination, headerToken, parseReply, postJSON } from "./network.js";

export function validateAIUrl(value: string, localOnly = true): URL {
  const url = destination(value, localOnly);
  if (url.href.includes("?")) throw new Error("Remove query parameters from SWITCHYARD_AI_BASE_URL");
  return url;
}

export function createAI(env: NodeJS.ProcessEnv) {
  const localOnly = env.LOCAL_AI_ONLY !== "false";
  const url = env.SWITCHYARD_AI_BASE_URL ? validateAIUrl(env.SWITCHYARD_AI_BASE_URL, localOnly) : undefined;
  const path = url?.pathname.replace(/\/+$/, "") ?? "";
  const openai = /\/v1(\/chat\/completions)?$/.test(path) || env.SWITCHYARD_AI_PROVIDER === "openai";
  const mode: "fallback" | "openai" | "ollama" = !url ? "fallback" : openai ? "openai" : "ollama";
  if (url) {
    const endpoint = openai ? "/v1/chat/completions" : "/api/chat";
    url.pathname = path.endsWith(endpoint) ? path : path.replace(/\/(v1|api)$/, "") + endpoint;
  }
  const headers: Record<string, string> = {};
  const token = env.SWITCHYARD_AI_API_KEY;
  if (token) headers.Authorization = `Bearer ${headerToken(token)}`;
  const model = env.SWITCHYARD_AI_MODEL || "llama3.1:8b";
  return {
    mode,
    allowFallback: !url || env.AI_FALLBACK === "true",
    async chat(system: string, user: string): Promise<unknown> {
      if (!url) throw new Error("No model endpoint configured");
      const payload = JSON.stringify({
        model,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        stream: false,
        ...(openai ? { temperature: 0, response_format: { type: "json_object" } }
          : { format: "json", options: { temperature: 0 } }),
      });
      type Reply = { message?: { content?: unknown } };
      const result = parseReply(await postJSON(url, payload, headers, localOnly, 30_000)) as
        (Reply & { choices?: Reply[] }) | null;
      const text = openai ? result?.choices?.[0]?.message?.content : result?.message?.content;
      if (typeof text !== "string") throw new Error("Missing model response");
      return parseReply(Buffer.from(text), token);
    },
  };
}
