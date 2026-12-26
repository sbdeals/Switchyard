import dns from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";

// The CLI ships independently. Match the dashboard's public-address policy,
// including metadata, documentation, carrier NAT and transition networks.
const reserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["3ffe::", 16], ["3fff::", 20],
] as const) reserved.addSubnet(network, prefix, network.includes(":") ? "ipv6" : "ipv4");
reserved.addAddress("168.63.129.16");

function publicAddress(address: string) {
  if (isIP(address) === 4) return !reserved.check(address);
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) &&
    !address.includes("%") && !reserved.check(address, "ipv6");
}

export type Bytes = AsyncIterable<Uint8Array | string>;

export async function readJson(stream: Bytes, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new Error("Input too large.");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

export function dashboardOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.SWITCHYARD_DASHBOARD_URL;
  if (raw && /^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(raw) && URL.canParse(raw)) {
    const { hostname, origin, port } = new URL(raw);
    if (port !== "0" && hostname.length <= 253 && hostname.includes(".") && !isIP(hostname) &&
        hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        !/\.(?:localhost|local|internal|home|lan|home\.arpa)$/.test(hostname) &&
        env.NODE_TLS_REJECT_UNAUTHORIZED !== "0") return origin;
  }
}

export function validSessionToken(token: string | undefined): token is string {
  return !!token && /^[A-Za-z0-9_-]{40,8192}$/.test(token);
}

export type RecoveryRequest = (url: string, options: {
  method: "POST" | "GET";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect: "error";
}) => Promise<{
  ok: boolean;
  status: number;
  body: (AsyncIterable<Uint8Array> & { cancel?: () => Promise<void> }) | null;
}>;

/** One resolution, one socket, no redirect. TLS still verifies the DNS name. */
export const requestDashboard: RecoveryRequest = async (url, { method, headers, signal, body }) => {
  const target = new URL(url);
  const answers = await Promise.race([
    dns.lookup(target.hostname, { all: true }),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  ]);
  if (!answers[0] || !answers.every(({ address }) => publicAddress(address))) throw new Error("Invalid dashboard address.");
  const { address } = answers[0];
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: address, port: target.port || 443, path: target.pathname + target.search,
      servername: target.hostname, rejectUnauthorized: true, agent: false, method, signal,
      headers: { ...headers, Host: target.host },
    }, response => {
      const status = response.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      if (!ok) response.destroy();
      resolve({ ok, status, body: ok ? response : null });
    });
    request.on("error", reject);
    request.end(body);
  });
};
