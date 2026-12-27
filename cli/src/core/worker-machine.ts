import { statfsSync } from "node:fs";
import { availableParallelism, freemem, homedir, networkInterfaces, totalmem } from "node:os";
import { isIPv4 } from "node:net";
import { z } from "zod";

import { containsSwitchyardCredential } from "../../../dashboard/src/lib/credential-pattern.js";
import type { Machine, Task } from "../../../dashboard/src/lib/devices/types.js";
import { dashboardOrigin, requestJson } from "./cluster-api.js";
import { run } from "./docker.js";
import { UserError } from "./errors.js";

export type Provider = { kind: "ollama" | "openai"; base: string };
export const modelName = z.string().min(1).max(200)
  .refine(value => value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && !containsSwitchyardCredential(value));
export const inferenceText = z.string().max(64_000).refine(text =>
  !!text.trim() && !/[\p{Cc}\p{Cs}]/u.test(text.replace(/[\r\n\t]/g, "")) && !containsSwitchyardCredential(text));

export function localProvider(kind: Provider["kind"], raw: string): Provider {
  const base = dashboardOrigin(kind === "openai" ? raw.replace(/\/v1\/?$/, "") : raw);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname)) {
    throw new UserError("Use a loopback model server on this machine.");
  }
  return { kind, base: base + (kind === "openai" ? "/v1" : "") };
}

export async function discoverModels(providers: Provider[], signal: AbortSignal) {
  const models = new Map<string, Provider>();
  const catalogs = await Promise.all(providers.map(async provider => {
    try {
      const ollama = provider.kind === "ollama";
      const data = await requestJson(new URL(provider.base + (ollama ? "/api/tags" : "/models")), undefined, {},
        AbortSignal.any([signal, AbortSignal.timeout(3500)]), 1024 * 1024);
      return ollama
        ? z.object({ models: z.array(z.object({ name: z.string() })) }).parse(data).models.map(m => m.name)
        : z.object({ data: z.array(z.object({ id: z.string() })) }).parse(data).data.map(m => m.id);
    } catch {
      return [];
    }
  }));
  let size = 0;
  for (const [index, names] of catalogs.entries()) {
    for (const name of names) {
      if (!modelName.safeParse(name).success || models.has(name)) continue;
      size += Buffer.byteLength(JSON.stringify(name)) + 1;
      if (models.size >= 128 || size > 24 * 1024) return models;
      models.set(name, providers[index]!);
    }
  }
  return models;
}

// Only accept an unambiguous text completion. A partial answer must never
// be mistaken for the complete result of a job or a Workbench action.
const noTools = {
  tool_calls: z.array(z.never()).max(0).nullish(), function_call: z.null().optional(),
  refusal: z.null().optional(), error: z.null().optional(),
};
const message = z.object({ ...noTools, role: z.literal("assistant").optional(), content: inferenceText });
const ollamaReply = z.object({ ...noTools, done: z.literal(true), done_reason: z.literal("stop"), message });
const compatibleReply = z.object({
  ...noTools, choices: z.tuple([z.object({ ...noTools, finish_reason: z.literal("stop"), message })]),
});

export async function inferLocal(provider: Provider, task: Extract<Task, { kind: "ai" }>, signal: AbortSignal) {
  if (!modelName.safeParse(task.model).success || !inferenceText.safeParse(task.prompt).success) throw new Error("Invalid request.");
  const ollama = provider.kind === "ollama";
  const request = { model: task.model, stream: false, messages: [{ role: "user", content: task.prompt }],
    ...(ollama ? { options: { num_predict: 2048 } } : { max_tokens: 2048 }) };
  const data = await requestJson(new URL(provider.base + (ollama ? "/api/chat" : "/chat/completions")), request, {},
    AbortSignal.any([signal, AbortSignal.timeout(120_000)]), 128 * 1024);
  const text = ollama ? ollamaReply.safeParse(data).data?.message.content
    : compatibleReply.safeParse(data).data?.choices[0].message.content;
  // Leave space in the poll for health, model names and the report envelope.
  if (!text || Buffer.byteLength(JSON.stringify(text)) > 90 * 1024) throw new Error("Invalid completion.");
  return text;
}

/** Do not pass the dashboard session, pairing or team secrets to probes or Docker. */
export function probeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA", "XDG_RUNTIME_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export async function detectGpu(): Promise<string | undefined> {
  const options = { env: probeEnvironment(), timeout: 3000 };
  const name = (raw: string) => containsSwitchyardCredential(raw) ? undefined :
    raw.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").slice(0, 200).replace(/[\ud800-\udbff]$/, "").trim() || undefined;
  if (process.platform === "darwin") {
    const info = await run("system_profiler", ["SPDisplaysDataType", "-json"], options);
    try {
      const model = JSON.parse(info.stdout).SPDisplaysDataType?.[0]?.sppci_model;
      return typeof model === "string" ? name(model) : undefined;
    } catch { return; }
  }
  if (process.platform === "win32") {
    const gpu = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_VideoController | Select-Object -First 1).Name"], options);
    return gpu.code === 0 ? name(gpu.stdout) : undefined;
  }
  const pci = await run("lspci", [], options);
  const display = /(?:VGA compatible controller|3D controller|Display controller): (.+)/i.exec(pci.stdout)?.[1];
  if (display) return name(display);
  const nvidia = await run("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], options);
  return nvidia.code === 0 ? name(nvidia.stdout) : undefined;
}

function privateAddress(ip: string): boolean {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
}

export function machineIp(lan: boolean): string {
  // Prefer the actual LAN over container bridges on a Docker host.
  const bridge = /^(?:docker|br-|veth|virbr|vEthernet \(Default Switch)/i;
  const ips = Object.entries(networkInterfaces())
    .sort(([a], [b]) => Number(bridge.test(a)) - Number(bridge.test(b)))
    .flatMap(([, entries]) => entries?.filter(entry => !entry.internal && !entry.address.includes("%"))
      .map(entry => entry.address) ?? []);
  const address = ips.find(privateAddress);
  if (lan && !address) throw new UserError("No private LAN IPv4 address is available. Remove --lan to use loopback.");
  return address ?? ips.find(isIPv4) ?? ips[0] ?? "127.0.0.1";
}

export function machineSnapshot(capabilities: Pick<Machine, "ip" | "slots" | "gpu" | "docker" | "models">): Machine {
  let diskBytes = 0;
  let freeDiskBytes = 0;
  try {
    const fs = statfsSync(homedir());
    diskBytes = fs.blocks * fs.bsize;
    freeDiskBytes = fs.bavail * fs.bsize;
  } catch { /* Some virtual filesystems do not report capacity. */ }
  return {
    ...capabilities, platform: process.platform, arch: process.arch,
    cpus: availableParallelism(), ramBytes: totalmem(), freeRamBytes: freemem(), diskBytes, freeDiskBytes,
  };
}
