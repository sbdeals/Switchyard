import "server-only";

import { DockerfileDetectionError, publicGitRequest, validatePublicGitUrl, type GitHttpRequest } from "./dockerfile-git-http";
import { extractGitPack, findGitFile, gitCommand, gitPackets, readGitPack } from "./dockerfile-git-protocol";
import { parseDockerfileExposedPort } from "./dockerfile-port";

export type DockerfileDetectionResult =
  | { status: "found"; dockerfile: string; dockerContextPath: string; exposedPort?: number }
  | { status: "absent" }
  | { status: "failed"; reason: string };

export type DefaultGitBranchResult =
  | { status: "resolved"; branch: string }
  | { status: "failed"; reason: string };

const MAX_DOCKERFILE_BYTES = 64 * 1024;
const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;
const MAX_DURATION_MS = 8000;

export function dockerfileBuildPaths(value?: string | null): { dockerfile: string; dockerContextPath: string } {
  const path = (value ?? "").trim().replace(/^\/+|\/+$/g, "");
  const parts = path.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === ".." || /[\\\x00-\x1f\x7f]/.test(part)) || path.length > 1024) {
    throw new DockerfileDetectionError("invalid build path");
  }
  const dockerContextPath = parts.join("/") || ".";
  return { dockerContextPath, dockerfile: dockerContextPath === "." ? "Dockerfile" : `${dockerContextPath}/Dockerfile` };
}

function validReference(value?: string | null): string {
  const ref = value || "HEAD";
  if (ref.length > 1024 || ref === "@" || ref.includes("..") || ref.includes("@{") ||
    /[\x00-\x20\x7f~^:?*\[\\]/.test(ref) || ref.endsWith(".") ||
    ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    throw new DockerfileDetectionError("invalid repository branch");
  }
  return ref;
}

function checkedText(body: Buffer): string {
  if (body.length > MAX_DOCKERFILE_BYTES) throw new DockerfileDetectionError("Dockerfile exceeded the 64 KiB size limit");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(body); }
  catch { throw new DockerfileDetectionError("Dockerfile is not valid UTF-8 text"); }
}

type ReadRequest = (url: URL, body?: Buffer, maxBytes?: number) => ReturnType<GitHttpRequest>;

/** Callers can share one deadline across branch resolution and file detection. */
function boundedRead(request: GitHttpRequest, requestedDeadline?: number) {
  const controller = new AbortController();
  const started = Date.now();
  const deadline = Math.min(started + MAX_DURATION_MS, requestedDeadline ?? Infinity);
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - started));
  let transferred = 0;
  const timedOut = () => controller.signal.aborted || Date.now() >= deadline;
  const check = () => {
    if (timedOut()) throw new DockerfileDetectionError("timed out after 8 seconds");
  };
  const read: ReadRequest = async (target, body, maxBytes = MAX_TRANSFER_BYTES) => {
    check();
    const limit = Math.min(maxBytes, MAX_TRANSFER_BYTES - transferred);
    const result = await request(target, {
      signal: controller.signal, maxBytes: limit, body,
      headers: { "Git-Protocol": "version=2", Accept: body ? "application/x-git-upload-pack-result" : target.pathname.endsWith("/info/refs") ? "application/x-git-upload-pack-advertisement" : "application/json", ...(body ? { "Content-Type": "application/x-git-upload-pack-request" } : {}) },
    });
    check();
    transferred += result.body.length;
    if (result.body.length > limit) throw new DockerfileDetectionError("repository response exceeded the size limit");
    return result;
  };
  return {
    read,
    check,
    failure: (error: unknown): { status: "failed"; reason: string } => ({
      status: "failed",
      reason: timedOut() ? "timed out after 8 seconds"
        : error instanceof DockerfileDetectionError ? error.message : "repository request failed",
    }),
    close: () => clearTimeout(timer),
  };
}

async function apiFile(url: URL, reference: string, file: string, read: ReadRequest): Promise<string | null | undefined> {
  const repository = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const github = url.hostname === "github.com" && !url.port && repository.split("/").length === 2;
  const gitlab = url.hostname === "gitlab.com" && !url.port && repository.split("/").length >= 2;
  if (!github && !gitlab) return undefined;
  const encodedFile = file.split("/").map(encodeURIComponent).join("/");
  const base = github
    ? `https://api.github.com/repos/${repository}`
    : `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository)}/repository`;
  const endpoint = github ? `${base}/contents/${encodedFile}?ref=${encodeURIComponent(reference)}`
    : `${base}/files/${encodeURIComponent(file)}/raw?ref=${encodeURIComponent(reference)}`;
  const response = await read(new URL(endpoint), undefined, MAX_DOCKERFILE_BYTES * 2);
  if (response.status === 200) {
    if (!github) return checkedText(response.body);
    const value = JSON.parse(response.body.toString()) as { type?: string; encoding?: string; content?: string; size?: number; target?: string; submodule_git_url?: string };
    if (value.type !== "file" || value.target || value.submodule_git_url) return null;
    if (typeof value.size !== "number" || !Number.isInteger(value.size) || value.size < 0 || value.size > MAX_DOCKERFILE_BYTES) {
      throw new DockerfileDetectionError("Dockerfile exceeded the 64 KiB size limit");
    }
    if (value.encoding !== "base64" || typeof value.content !== "string") {
      throw new DockerfileDetectionError("invalid repository API response");
    }
    const encoded = value.content.replace(/\s/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new DockerfileDetectionError("invalid repository API response");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.length !== value.size) throw new DockerfileDetectionError("invalid repository API response");
    return checkedText(decoded);
  }
  if (response.status === 404) {
    // APIs also use 404 for private repos and unknown refs. Only call a file
    // absent when the requested revision itself is demonstrably accessible.
    const revision = await read(new URL(`${base}/commits/${encodeURIComponent(reference)}`), undefined, 256 * 1024);
    if (revision.status === 200) return null;
  }
  // Public smart HTTP can still work when the API is rate limited/unavailable.
  return undefined;
}

async function gitDiscovery(url: URL, read: ReadRequest): Promise<{ rpc: URL; format: "sha1" | "sha256"; capabilities: string[] }> {
  const base = url.href.replace(/\/+$/, "");
  const advertisement = await read(new URL(`${base}/info/refs?service=git-upload-pack`), undefined, 64 * 1024);
  if (advertisement.status !== 200) throw new DockerfileDetectionError("public repository could not be read");
  const capabilities = gitPackets(advertisement.body).filter((packet) => packet !== null).map((packet) => packet.toString().trim());
  if (!capabilities.includes("version 2") || !capabilities.some((entry) => /^ls-refs(?:=|$)/.test(entry))) {
    throw new DockerfileDetectionError("Git host does not support protocol v2");
  }
  const format = capabilities.find((entry) => entry.startsWith("object-format="))?.slice(14) ?? "sha1";
  if (format !== "sha1" && format !== "sha256") throw new DockerfileDetectionError("unsupported Git object format");
  // Preserve a safely followed canonical repository redirect for subsequent RPCs.
  const rpc = new URL(advertisement.url);
  if (!rpc.pathname.endsWith("/info/refs")) throw new DockerfileDetectionError("invalid Git discovery redirect");
  rpc.pathname = rpc.pathname.slice(0, -"info/refs".length) + "git-upload-pack";
  rpc.search = "";
  return { rpc, format, capabilities };
}

async function gitFile(url: URL, reference: string, file: string, read: ReadRequest): Promise<string | null> {
  const { rpc, format, capabilities } = await gitDiscovery(url, read);
  const fetchCapabilities = capabilities.find((entry) => entry.startsWith("fetch="))?.slice(6).split(" ") ?? [];
  if (!fetchCapabilities.includes("filter") || !fetchCapabilities.includes("shallow")) {
    throw new DockerfileDetectionError("Git host does not support bounded shallow filtered fetches");
  }
  const oidPattern = format === "sha1" ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
  const ref = reference === "HEAD" || reference.startsWith("refs/") ? reference : `refs/heads/${reference}`;
  const refs = await read(rpc, gitCommand("ls-refs", ["symrefs", "peel", `ref-prefix ${ref}`], format), 256 * 1024);
  if (refs.status !== 200) throw new DockerfileDetectionError("repository branch could not be read");
  let commitId: string | undefined;
  for (const packet of gitPackets(refs.body)) {
    if (!packet) continue;
    const [oid, name, ...attrs] = packet.toString().trim().split(" ");
    if (name === ref && oidPattern.test(oid)) {
      const peeled = attrs.find((attr) => attr.startsWith("peeled:"))?.slice(7);
      commitId = peeled && oidPattern.test(peeled) ? peeled : oid;
    }
  }
  if (!commitId && oidPattern.test(reference)) commitId = reference;
  if (!commitId) throw new DockerfileDetectionError("repository branch was not found");
  const trees = await read(rpc, gitCommand("fetch", [`want ${commitId}`, "deepen 1", "filter blob:none", "no-progress", "ofs-delta", "done"], format));
  if (trees.status !== 200) throw new DockerfileDetectionError("repository tree could not be read");
  const objects = readGitPack(extractGitPack(trees.body), format);
  const fileId = findGitFile(objects, commitId, file, format === "sha1" ? 20 : 32);
  if (!fileId) return null;
  let blob = objects.get(fileId);
  if (!blob) {
    const response = await read(rpc, gitCommand("fetch", [`want ${fileId}`, "no-progress", "done"], format), MAX_DOCKERFILE_BYTES * 2);
    if (response.status !== 200) throw new DockerfileDetectionError("Dockerfile contents could not be read");
    blob = readGitPack(extractGitPack(response.body), format).get(fileId);
  }
  if (blob?.type !== 3) throw new DockerfileDetectionError("invalid Dockerfile Git object");
  return checkedText(blob.data);
}

function defaultBranchName(value: unknown): string {
  if (typeof value !== "string" || !value || value === "HEAD" || value.startsWith("-") || value.startsWith("refs/")) {
    throw new DockerfileDetectionError("invalid repository default branch");
  }
  try { return validReference(value); }
  catch { throw new DockerfileDetectionError("invalid repository default branch"); }
}

/** Resolve only public metadata/HEAD; no pack fetch, checkout, or credentials. */
export async function resolveDefaultGitBranch(
  repositoryUrl: string,
  request: GitHttpRequest = publicGitRequest,
  deadline?: number,
): Promise<DefaultGitBranchResult> {
  const operation = boundedRead(request, deadline);
  try {
    const url = validatePublicGitUrl(repositoryUrl);
    const repository = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    if (url.hostname === "github.com" && !url.port && repository.split("/").length === 2) {
      const response = await operation.read(new URL(`https://api.github.com/repos/${repository}`), undefined, 256 * 1024);
      if (response.status === 200) {
        let metadata: unknown;
        try { metadata = JSON.parse(response.body.toString()); }
        catch { throw new DockerfileDetectionError("invalid repository API response"); }
        const branch = defaultBranchName(metadata && typeof metadata === "object" && "default_branch" in metadata ? metadata.default_branch : undefined);
        return { status: "resolved", branch };
      }
      // API rate limits, missing public metadata and outages can still leave
      // the unauthenticated Git endpoint available.
    }
    const { rpc, format } = await gitDiscovery(url, operation.read);
    const refs = await operation.read(rpc, gitCommand("ls-refs", ["symrefs", "ref-prefix HEAD"], format), 64 * 1024);
    if (refs.status !== 200) throw new DockerfileDetectionError("repository default branch could not be read");
    const oidPattern = format === "sha1" ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
    for (const packet of gitPackets(refs.body)) {
      if (!packet) continue;
      const [oid, name, ...attributes] = packet.toString().trim().split(" ");
      if (name !== "HEAD" || (!oidPattern.test(oid) && oid !== "unborn")) continue;
      const targets = attributes.filter((attribute) => attribute.startsWith("symref-target:"));
      if (targets.length !== 1 || !targets[0].startsWith("symref-target:refs/heads/")) {
        throw new DockerfileDetectionError("repository HEAD does not identify a default branch");
      }
      return { status: "resolved", branch: defaultBranchName(targets[0].slice("symref-target:refs/heads/".length)) };
    }
    throw new DockerfileDetectionError("repository default branch was not found");
  } catch (error) {
    return operation.failure(error);
  } finally {
    operation.close();
  }
}

/** Best effort, read-only detection; no git binary, disk clone, or credentials. */
export async function detectDockerfile(
  input: { url: string; branch?: string | null; buildPath?: string | null },
  request: GitHttpRequest = publicGitRequest,
  deadline?: number,
): Promise<DockerfileDetectionResult> {
  const operation = boundedRead(request, deadline);
  try {
    const url = validatePublicGitUrl(input.url);
    const reference = validReference(input.branch);
    const paths = dockerfileBuildPaths(input.buildPath);
    const { read } = operation;
    const api = await apiFile(url, reference, paths.dockerfile, read);
    const text = api === undefined ? await gitFile(url, reference, paths.dockerfile, read) : api;
    operation.check();
    return text === null ? { status: "absent" } : { status: "found", ...paths, exposedPort: parseDockerfileExposedPort(text) };
  } catch (error) {
    return operation.failure(error);
  } finally {
    operation.close();
  }
}
