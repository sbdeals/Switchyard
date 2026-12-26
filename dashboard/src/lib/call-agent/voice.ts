import "server-only";
import { request as requestHTTP } from "node:http";
import { request as requestHTTPS } from "node:https";
import { isIPv4 } from "node:net";
import { redactPII } from "./redact";

type Service = "whisper" | "ollama" | "piper";

// Only operators can choose endpoints. Pin localhost to an IP, check the raw
// spelling before WHATWG normalization and never resolve arbitrary hostnames.
export function localVoiceURL(base: string): URL {
  const match = /^(https?):\/\/(localhost|\[::1\]|[0-9.]+)(?::([1-9]\d{0,4}))?\/?$/i.exec(base);
  if (match) {
    const [, protocol, host, port] = match;
    const address = host.toLowerCase() === "localhost" ? "127.0.0.1" : host;
    const [a, b] = address.split(".").map(Number);
    const local = address === "[::1]" || (isIPv4(address) && (
      a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    ));
    if (local && (!port || Number(port) <= 65535)) {
      return new URL(`${protocol}://${address}${port ? ":" + port : ""}`);
    }
  }
  throw new Error("Use an HTTP(S) origin on loopback or a private IPv4 address.");
}

function endpoint(service: Service, path: string): URL {
  const bases = {
    whisper: process.env.SWITCHYARD_WHISPER_URL ?? "http://127.0.0.1:8080",
    ollama: process.env.SWITCHYARD_OLLAMA_URL ?? "http://127.0.0.1:11434",
    piper: process.env.SWITCHYARD_PIPER_URL ?? "http://127.0.0.1:5000",
  };
  const url = localVoiceURL(bases[service]);
  url.pathname = path;
  return url;
}

// Direct sockets avoid application and environment proxy settings. Never
// follow redirects. Limit both elapsed time and bytes, including chunked data.
async function exchange(service: Service, path: string, payload?: FormData | object) {
  const url = endpoint(service, path);
  const issue = url.protocol === "https:" ? requestHTTPS : requestHTTP;
  const data = payload && (payload instanceof FormData ? new Response(payload) : Response.json(payload));
  const bytes = data && Buffer.from(await data.arrayBuffer());
  const limit = !data ? 512 * 1024 : service === "piper" ? 2 * 1024 * 1024 : 64 * 1024;

  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(new Error("Local voice service unavailable."));
    const request = issue(url, {
      agent: false,
      method: data ? "POST" : "GET",
      signal: AbortSignal.timeout(data ? 4000 : 1000),
      headers: data && bytes ? {
        "Content-Type": data.headers.get("content-type")!,
        "Content-Length": bytes.length,
      } : {},
    }, response => {
      response.on("error", fail);
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        return fail();
      }
      let received = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > limit) {
          response.destroy();
          return fail();
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks)));
    });
    request.on("error", fail);
    request.end(bytes);
  });
}

export async function probeVoiceStack(): Promise<Record<Service, boolean>> {
  const [whisper, ollama, piper] = await Promise.allSettled([
    exchange("whisper", "/"),
    localOllamaModel(),
    exchange("piper", "/health"),
  ]);
  return {
    whisper: whisper.status === "fulfilled",
    ollama: ollama.status === "fulfilled",
    piper: piper.status === "fulfilled",
  };
}

function readJSON(body: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Do not leak provider response fragments via parser errors.
  }
  throw new Error("Invalid local voice response.");
}

function readText(body: Buffer, key: "text" | "response"): string {
  const value = readJSON(body)[key];
  if (typeof value === "string" && value.trim() && value.length <= 1000) return value.trim();
  throw new Error("Invalid local voice response.");
}

// A RIFF magic number alone says nothing about the codec or lengths. Accept
// a single bounded stream of 16-bit PCM and skip padded metadata chunks.
function waveParts(bytes: Uint8Array) {
  const wave = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (wave.length < 44 || wave.toString("latin1", 0, 4) !== "RIFF" ||
      wave.readUInt32LE(4) !== wave.length - 8 || wave.toString("latin1", 8, 12) !== "WAVE") return;
  let format: Buffer | undefined;
  let samples: Buffer | undefined;
  for (let offset = 12; offset < wave.length;) {
    if (offset + 8 > wave.length) return;
    const kind = wave.toString("latin1", offset, offset + 4);
    const size = wave.readUInt32LE(offset + 4);
    offset += 8;
    const end = offset + size + (size % 2);
    if (end > wave.length) return;
    if (kind === "fmt ") {
      if (format || size < 16 || wave.readUInt16LE(offset) !== 1) return;
      const channels = wave.readUInt16LE(offset + 2);
      const rate = wave.readUInt32LE(offset + 4);
      if (channels < 1 || channels > 2 || rate < 8000 || rate > 48000 ||
          wave.readUInt32LE(offset + 8) !== rate * channels * 2 ||
          wave.readUInt16LE(offset + 12) !== channels * 2 ||
          wave.readUInt16LE(offset + 14) !== 16) return;
      format = wave.subarray(offset, offset + 16);
    } else if (kind === "data") {
      if (!format || samples || !size || size % format.readUInt16LE(12)) return;
      samples = wave.subarray(offset, end);
    }
    offset = end;
  }
  if (format && samples) return { format, samples };
}

export function isWave(bytes: Uint8Array): boolean {
  return !!waveParts(bytes);
}

// Neither the transcription service nor the SIP relay needs file metadata
// such as recorder identifiers, names, comments or dates.
function audioOnly(bytes: Uint8Array) {
  const parts = waveParts(bytes);
  if (!parts) throw new Error("Expected PCM WAV audio.");
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + parts.samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  parts.format.copy(header, 20);
  header.write("data", 36);
  header.writeUInt32LE(parts.samples.length, 40);
  return Buffer.concat([header, parts.samples]);
}

/** whisper.cpp server. Keep unmasked text in memory only for capture. */
export async function transcribe(audio: Uint8Array): Promise<string> {
  if (audio.byteLength > 512 * 1024) throw new Error("Voice input too large.");
  const form = new FormData();
  form.append("file", new Blob([audioOnly(audio)], { type: "audio/wav" }), "intake.wav");
  form.append("response_format", "json");
  return readText(await exchange("whisper", "/inference", form), "text");
}

// A local daemon can serve a cloud model under a local-looking alias. Check
// the installed model metadata without transmitting any part of the call.
async function localOllamaModel(): Promise<string> {
  const model = process.env.SWITCHYARD_OLLAMA_MODEL ?? "llama3.2";
  if (!/^[a-z0-9_.-]+(?::[a-z0-9_.-]+)?$/i.test(model) || /cloud/i.test(model)) {
    throw new Error("Choose a local Ollama model.");
  }
  const name = model.includes(":") ? model : model + ":latest";
  const { models } = readJSON(await exchange("ollama", "/api/tags"));
  if (Array.isArray(models)) {
    const matches = models.filter(item => item?.name === name);
    const entry = matches[0];
    if (matches.length === 1 && (entry.model === undefined || entry.model === name) &&
        entry.remote_host === undefined && entry.remote_model === undefined) return name;
  }
  throw new Error("Install a local Ollama model.");
}

/** The model only needs the operator's voice and the next question. Keeping
 * caller text out of the prompt also keeps spoken instructions out of it. */
export async function generateReply(persona: string, question: string): Promise<string> {
  const model = await localOllamaModel();
  const reply = await exchange("ollama", "/api/generate", {
    model,
    stream: false,
    options: { temperature: 0, num_predict: 96 },
    system: `${redactPII(persona)}\nRephrase only the supplied question briefly. Never invent actions or commitments.`,
    prompt: redactPII(question),
  });
  const text = redactPII(readText(reply, "response"));
  if (/[<>\p{Cc}]/u.test(text)) throw new Error("Expected plain speech.");
  return text;
}

/** Piper HTTP server. Never send caller audio or recorded media URLs. */
export async function synthesize(reply: string): Promise<Uint8Array> {
  const wave = await exchange("piper", "/synthesize", { text: redactPII(reply) });
  return audioOnly(wave);
}
