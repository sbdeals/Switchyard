import "server-only";
import { request } from "node:http";
import type { Step } from "./types";

type AiStep = Extract<Step, { type: "ai" }>;
type Scalar = string | number | boolean;

function invalid(): never {
  throw new Error("Inference failed.");
}

/** Only the operator can configure an Ollama-compatible adapter. Local steps
 * fail closed when the local adapter is missing, even when sharing is enabled. */
export async function infer(step: AiStep, prompt: string): Promise<Record<string, Scalar>> {
  const local = process.env.SWITCHYARD_WORKFLOW_AI_SOCKET;
  const socketPath = step.localOnly ? local : process.env.SWITCHYARD_WORKFLOW_AI_SHARED_SOCKET || local;
  const model = process.env.SWITCHYARD_WORKFLOW_AI_MODEL;
  if (!socketPath?.startsWith("/") || !model) invalid();
  const properties = Object.fromEntries(Object.entries(step.schema).map(([key, type]) => [key, { type }]));
  const body = JSON.stringify({
    model, prompt, stream: false,
    format: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const req = request({
        socketPath, method: "POST", path: "/api/generate", agent: false,
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, res => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject();
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 65536) {
            res.destroy();
            reject();
          } else chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString()));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });
    const output = JSON.parse(JSON.parse(raw).response);
    if (!output || Object.getPrototypeOf(output) !== Object.prototype
      || Object.keys(output).length !== Object.keys(properties).length
      || Object.entries(step.schema).some(([key, type]) => !Object.hasOwn(output, key) || typeof output[key] !== type
        || (type === "number" && !Number.isFinite(output[key])))) invalid();
    return output;
  } catch {
    return invalid();
  }
}
