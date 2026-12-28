import "server-only";
import { parseImageReference } from "./image-ref";

const TIMEOUT_MS = 5000;
const MAX_METADATA_BYTES = 1024 * 1024;
const DIGEST = /^sha256:[a-fA-F0-9]{64}$/;
// Exact registry-owned CDN hosts only; never follow arbitrary blob locations.
// Docker: docs.docker.com/desktop/enterprise/allow-list/
// GitHub: docs.github.com/en/actions/reference/runners/larger-runners
const DOCKER_BLOB_HOSTS = new Set(["production.cloudfront.docker.com", "production.cloudflare.docker.com"]);
const GITHUB_BLOB_HOSTS = new Set(["pkg-containers.githubusercontent.com"]);
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject : null;
}

/** Registry metadata is untrusted; cap streamed bodies, including chunked responses. */
async function readMetadata(response: Response): Promise<JsonObject | null> {
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_METADATA_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_METADATA_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

interface Options { fetcher?: typeof fetch; architecture?: string }
/** What an image says it needs: the ports it listens on, and the folders it wants to keep. */
interface ImageNeeds { ports: string[]; volumes: string[] }

/**
 * Inspect public image config without pulling image layers. Only fixed Docker
 * Hub/ghcr endpoints are used. Config blobs may follow one known CDN redirect
 * without the registry token. Missing/private metadata is null.
 */
async function readRegistryImage(image: string, options: Options): Promise<ImageNeeds | null> {
  const ref = parseImageReference(image);
  if (!ref || !["docker.io", "ghcr.io"].includes(ref.registry)) return null;
  const fetcher = options.fetcher ?? fetch;
  const architecture = options.architecture ?? (process.arch === "x64" ? "amd64" : process.arch);
  const hub = ref.registry === "docker.io";
  const registry = hub ? "https://registry-1.docker.io" : "https://ghcr.io";
  const query = new URLSearchParams({
    service: hub ? "registry.docker.io" : "ghcr.io",
    scope: `repository:${ref.repository}:pull`,
  });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request: RequestInit = {
    method: "GET", signal: controller.signal, credentials: "omit",
    redirect: "error", cache: "no-store",
  };

  try {
    return await Promise.race([
      (async (): Promise<ImageNeeds | null> => {
        const auth = await readMetadata(await fetcher(
          `${hub ? "https://auth.docker.io/token" : "https://ghcr.io/token"}?${query}`,
          request,
        ));
        const token = auth?.token ?? auth?.access_token;
        if (typeof token !== "string" || !token || token.length > 8192 || /[\r\n]/.test(token)) return null;
        const get = async (path: string, blob = false) => {
          controller.signal.throwIfAborted();
          const response = await fetcher(`${registry}/v2/${ref.repository}/${path}`, {
            ...request, redirect: blob ? "manual" : "error",
            headers: { Accept: ACCEPT, Authorization: `Bearer ${token}` },
          });
          if (!blob || ![301, 302, 303, 307, 308].includes(response.status)) return readMetadata(response);
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location) return null;
          const target = new URL(location);
          if (target.protocol !== "https:" || target.port || target.username || target.password ||
              !(hub ? DOCKER_BLOB_HOSTS : GITHUB_BLOB_HOSTS).has(target.hostname)) return null;
          controller.signal.throwIfAborted();
          // Signed CDN URLs authenticate themselves; never forward the Bearer token.
          return readMetadata(await fetcher(target.toString(), request));
        };
        let manifest = await get(`manifests/${ref.digest ?? ref.tag}`);
        if (Array.isArray(manifest?.manifests)) {
          const selected = manifest.manifests.map(object).find((entry) => {
            const platform = object(entry?.platform);
            return platform?.os === "linux" && platform.architecture === architecture;
          });
          if (typeof selected?.digest !== "string" || !DIGEST.test(selected.digest)) return null;
          manifest = await get(`manifests/${selected.digest}`);
        }
        const digest = object(manifest?.config)?.digest;
        if (typeof digest !== "string" || !DIGEST.test(digest)) return null;
        const blob = await get(`blobs/${digest}`, true);
        if (!blob) return null;
        const config = object(blob.config);
        const ports = Object.keys(object(config?.ExposedPorts) ?? {}).filter((key) => {
          const match = key.match(/^(\d+)\/(tcp|udp)$/);
          return match && Number(match[1]) >= 1 && Number(match[1]) <= 65535;
        });
        return { ports, volumes: Object.keys(object(config?.Volumes) ?? {}) };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Image metadata lookup timed out"));
        }, TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const g = globalThis as unknown as { __switchyardImageNeeds?: Map<string, Promise<ImageNeeds | null>> };
const known = (g.__switchyardImageNeeds ??= new Map());

/** A new app asks for both, one after the other, and Docker Hub counts every question. */
function readOnce(image: string, options: Options): Promise<ImageNeeds | null> {
  if (options.fetcher) return readRegistryImage(image, options);
  let needs = known.get(image);
  if (!needs) {
    known.set(image, needs = readRegistryImage(image, options));
    setTimeout(() => known.delete(image), 60_000).unref();
  }
  return needs;
}

export const readRegistryImageExposedPorts = async (image: string, options: Options = {}): Promise<string[]> => (await readOnce(image, options))?.ports ?? [];

/** Null: nobody could find out. */
export const readRegistryImageVolumes = async (image: string, options: Options = {}): Promise<string[] | null> => (await readOnce(image, options))?.volumes ?? null;
