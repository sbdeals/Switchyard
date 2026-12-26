import { describe, expect, it } from "vitest";
import { normalizeAiEndpoint, openAiBaseUrl } from "./ai-endpoint";

describe("AI node endpoints", () => {
  it.each([
    "http://localhost:11434", "http://127.0.0.1", "http://host.docker.internal:8000/v1",
    "http://[::1]:1234", "http://[fd7a:115c:a1e0::1]", "http://192.168.0.24:8000",
    "http://10.4.0.42", "http://172.17.0.2", "http://100.64.0.1:11434", "http://100.127.255.254",
    "https://mini.my-tailnet.ts.net", "http://ollama:11434", "https://api.openai.com/v1",
    "https://inference.example.org/proxy/local-llama/v1",
  ])("permits local, private, tailnet and public destinations %s", (endpoint) => {
    expect(normalizeAiEndpoint(endpoint)).toBe(endpoint);
  });

  it("normalizes the origin and base path without duplicating the SDK's v1 prefix", () => {
    expect(normalizeAiEndpoint("HTTPS://PROVIDER.EXAMPLE:443/proxy/")).toBe("https://provider.example/proxy");
    expect(openAiBaseUrl("http://localhost:11434/")).toBe("http://localhost:11434/v1");
    expect(openAiBaseUrl("https://provider.example/proxy/v1/")).toBe("https://provider.example/proxy/v1");
  });

  it.each([
    "http://169.254.169.254/latest", "http://169.254.170.2", "http://metadata.google.internal.",
    "http://MeTaDaTa.GOOGLE.internal", "http://metadata", "http://100.100.100.200",
    "http://[fd00:ec2::254]", "http://[fd20:ce::254]", "http://[fe80::1]", "http://[fc::1]", "http://[fd0::1]",
    "http://[::ffff:169.254.169.254]", "http://[::ffff:a9fe:a9fe]", "http://[64:ff9b::a9fe:a9fe]",
    "http://2852039166", "http://0xa9fea9fe", "http://0251.0376.0251.0376", "http://169.254.43518",
    "http://0.0.0.0", "http://[::]", "http://224.0.0.1", "http://127.1",
  ])("blocks special destinations and ambiguous numeric URL %s", (endpoint) => {
    expect(() => normalizeAiEndpoint(endpoint)).toThrow();
    expect(() => openAiBaseUrl(endpoint)).toThrow();
  });

  it.each([
    undefined, null, 123, {}, "", "host", "file:///tmp/test", "javascript:alert(1)", "ftp://example.org",
    "http://", "https:/host", "https:///host", "http://bad..label", "http://a-.net", "http://host:0",
    "http://host:99999", "https://host:", "https://:@host", "https://@host", "https://user@host",
    "https://user:private-token@host", "https://host?key=private-token", "https://host/#private-token",
    "https://host/$KEY", "https://host/../v1", "https://host/\\user@other", "https://host/%0d%0a",
    "http://local\nhost", "http://host/\nNEW_VAR=value", "https://host/ some path",
  ])("rejects malformed URLs, credentials and dotenv syntax (%s)", (value) => {
    expect(() => normalizeAiEndpoint(value)).toThrow(/^Enter an HTTP\(S\) endpoint without credentials, query parameters or fragments\.$/);
  });
});
