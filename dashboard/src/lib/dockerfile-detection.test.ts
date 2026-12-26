import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { detectDockerfile, dockerfileBuildPaths } from "./dockerfile-detection";
import { gitPacket, gitPackets, readGitPack, findGitFile } from "./dockerfile-git-protocol";
import { parseDockerfileExposedPort } from "./dockerfile-port";
import type { GitHttpRequest } from "./dockerfile-git-http";

const names = ["", "commit", "tree", "blob", "tag"];
const objectId = (type: number, data: Buffer, format = "sha1") => createHash(format).update(`${names[type]} ${data.length}\0`).update(data).digest("hex");
const dataPacket = (text: string | Buffer) => gitPacket(text);
const packets = (...values: (string | Buffer)[]) => Buffer.concat([...values.map(dataPacket), Buffer.from("0000")]);

function entry(type: number, data: Buffer, base?: Buffer) {
  const header: number[] = [];
  let remaining = Math.floor(data.length / 16);
  header.push((type << 4) | (data.length & 15) | (remaining ? 128 : 0));
  while (remaining) {
    const byte = remaining & 127;
    remaining = Math.floor(remaining / 128);
    header.push(byte | (remaining ? 128 : 0));
  }
  return Buffer.concat([Buffer.from(header), base ?? Buffer.alloc(0), deflateSync(data)]);
}

function pack(entries: Buffer[], format = "sha1") {
  const header = Buffer.alloc(12);
  header.write("PACK");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  const body = Buffer.concat([header, ...entries]);
  return Buffer.concat([body, createHash(format).update(body).digest()]);
}

function treeEntry(name: string, id: string, mode = "100644") {
  return Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]);
}

function fixture(options: { subdir?: string; absent?: boolean; mode?: string; text?: string; format?: "sha1" | "sha256" } = {}) {
  const format = options.format ?? "sha1";
  const blob = Buffer.from(options.text ?? "FROM golang AS build\nEXPOSE 3000\nFROM scratch\nEXPOSE 9090/tcp\n");
  const blobId = objectId(3, blob, format);
  let tree = options.absent ? Buffer.alloc(0) : treeEntry("Dockerfile", blobId, options.mode);
  const trees = [entry(2, tree)];
  for (const name of (options.subdir?.split("/") ?? []).reverse()) {
    tree = treeEntry(name, objectId(2, tree, format), "40000");
    trees.push(entry(2, tree));
  }
  const commit = Buffer.from(`tree ${objectId(2, tree, format)}\n\nfixture\n`);
  return { commitId: objectId(1, commit, format), blobId, blob, trees: pack([entry(1, commit), ...trees], format), blobs: pack([entry(3, blob)], format) };
}

function gitResponse(packData: Buffer) {
  return packets("shallow-info\n", `shallow ${"a".repeat(40)}\n`, "packfile\n", Buffer.concat([Buffer.from([1]), packData]));
}

function scripted(responses: { body?: Buffer | string; status?: number }[]) {
  return vi.fn<GitHttpRequest>(async (url) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected extra request");
    return { url, status: response.status ?? 200, body: Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body ?? "") };
  });
}

function gitRequests(options: Parameters<typeof fixture>[0] = {}) {
  const files = fixture(options);
  const request = scripted([
    { body: packets("version 2\n", "ls-refs=unborn\n", "fetch=shallow filter\n", `object-format=${options?.format ?? "sha1"}\n`) },
    { body: packets(`${files.commitId} HEAD symref-target:refs/heads/main\n`, `${files.commitId} refs/heads/feature/docker\n`) },
    { body: gitResponse(files.trees) },
    { body: gitResponse(files.blobs) },
  ]);
  return { request, ...files };
}

afterEach(() => vi.useRealTimers());

describe("Dockerfile port and build root", () => {
  it.each([
    ["FROM node\nEXPOSE 9090", 9090],
    ["FROM node\nEXPOSE 53/udp 8080/tcp 443", 8080],
    ["FROM node\nEXPOSE 0 65536 $PORT 3000", 3000],
    ["FROM node AS build\nEXPOSE 3000\nFROM scratch\nEXPOSE 9090", 9090],
    ["FROM node AS base\nEXPOSE 9090\nFROM base AS app", 9090],
    ["FROM node AS build\nEXPOSE 3000\nFROM scratch", undefined],
    ["# EXPOSE 9090\nFROM node\nexpose 8080/tcp", 8080],
    ["FROM node\nEXPOSE \\\n# comment\n 9090", 9090],
    ["# escape=`\nFROM node\nEXPOSE `\n 9090", 9090],
    ["FROM node\nEXPOSE $PORT 53/udp", undefined],
    ["FROM alpine\nEXPOSE 22 3000", 3000],
    ["FROM alpine\nEXPOSE 22 443 80", 443],
    ["FROM alpine\nEXPOSE 25", 25],
    ["FROM node\nRUN <<EOF\nEXPOSE 4444\nFROM scratch\nEOF\nEXPOSE 9090", 9090],
    ["FROM node\nCOPY <<-'EOF' /file\nEXPOSE 4444\n\tEOF\nEXPOSE 9090", 9090],
  ])("parses final-stage TCP ports: %s", (text, expected) => {
    expect(parseDockerfileExposedPort(text)).toBe(expected);
  });

  it.each(["", ".", "/", "./", null, undefined])("normalizes root %s", (path) => {
    expect(dockerfileBuildPaths(path)).toEqual({ dockerfile: "Dockerfile", dockerContextPath: "." });
  });

  it("normalizes nested build paths and rejects traversal", () => {
    expect(dockerfileBuildPaths("/apps/./api/")).toEqual({ dockerfile: "apps/api/Dockerfile", dockerContextPath: "apps/api" });
    for (const path of ["../api", "api/../../", "api\\docker", "api\0x"]) expect(() => dockerfileBuildPaths(path)).toThrow("invalid build path");
  });
});

describe("public repository Dockerfile detection", () => {
  it("uses GitHub's public API with the selected branch and build root", async () => {
    const content = "FROM scratch\nEXPOSE 9090\n";
    const request = scripted([{ body: JSON.stringify({ type: "file", encoding: "base64", size: content.length, content: Buffer.from(content).toString("base64") }) }]);
    expect(await detectDockerfile({ url: "https://github.com/example/service.git", branch: "feature/docker", buildPath: "/services/api/" }, request)).toEqual({
      status: "found", dockerfile: "services/api/Dockerfile", dockerContextPath: "services/api", exposedPort: 9090,
    });
    expect(request.mock.calls[0][0].href).toBe("https://api.github.com/repos/example/service/contents/services/api/Dockerfile?ref=feature%2Fdocker");
    expect(request.mock.calls[0][1].headers).not.toHaveProperty("Authorization");
  });

  it("uses GitLab's API with nested groups and the default branch", async () => {
    const request = scripted([{ body: "FROM node\nEXPOSE 9090" }]);
    expect(await detectDockerfile({ url: "https://gitlab.com/org/group/service.git" }, request)).toMatchObject({ status: "found", exposedPort: 9090 });
    expect(request.mock.calls[0][0].href).toBe("https://gitlab.com/api/v4/projects/org%2Fgroup%2Fservice/repository/files/Dockerfile/raw?ref=HEAD");
  });

  it("distinguishes an absent file from an inaccessible revision", async () => {
    const request = scripted([{ status: 404 }, { body: "{}" }]);
    expect(await detectDockerfile({ url: "https://github.com/org/repo", branch: "main" }, request)).toEqual({ status: "absent" });
    expect(request.mock.calls[1][0].pathname).toBe("/repos/org/repo/commits/main");
  });

  it("falls back to smart HTTP when a provider API is rate limited", async () => {
    const { request: git } = gitRequests();
    let first = true;
    const request: GitHttpRequest = (url, options) => {
      if (first) { first = false; return Promise.resolve({ url, status: 403, body: Buffer.alloc(0) }); }
      return git(url, options);
    };
    expect(await detectDockerfile({ url: "https://github.com/org/repo" }, request)).toMatchObject({ status: "found", exposedPort: 9090 });
  });

  it.each(["sha1", "sha256"] as const)("reads a root Dockerfile on any public host using %s Git objects", async (format) => {
    const { request, blobId } = gitRequests({ format });
    expect(await detectDockerfile({ url: "https://code.example.org/user/repo.git" }, request)).toEqual({ status: "found", dockerfile: "Dockerfile", dockerContextPath: ".", exposedPort: 9090 });
    expect(request.mock.calls).toHaveLength(4);
    const commands = request.mock.calls.map(([, options]) => options.body?.toString() ?? "");
    expect(commands[1]).toContain("ref-prefix HEAD");
    expect(commands[2]).toContain("deepen 1");
    expect(commands[2]).toContain("filter blob:none");
    expect(commands[3]).toContain(`want ${blobId}`);
    expect(commands[3]).not.toContain("filter blob:none");
  });

  it("walks the configured directory and selected branch", async () => {
    const { request } = gitRequests({ subdir: "services/api" });
    expect(await detectDockerfile({ url: "https://code.example.org/repo", branch: "feature/docker", buildPath: "/services/api" }, request)).toMatchObject({
      status: "found", dockerfile: "services/api/Dockerfile", dockerContextPath: "services/api",
    });
    expect(request.mock.calls[1][1].body?.toString()).toContain("ref-prefix refs/heads/feature/docker");
  });

  it.each([{ absent: true }, { mode: "120000" }, { mode: "160000" }])("does not fetch a blob for missing/nonregular Dockerfiles: %j", async (options) => {
    const { request } = gitRequests(options);
    expect(await detectDockerfile({ url: "https://code.example.org/repo" }, request)).toEqual({ status: "absent" });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("fails safely on old protocols, missing filter capability and unknown branches", async () => {
    for (const capabilities of [packets("version 1\n"), packets("version 2\n", "ls-refs\n", "fetch=shallow\n")]) {
      const request = scripted([{ body: capabilities }]);
      expect(await detectDockerfile({ url: "https://code.example.org/repo" }, request)).toMatchObject({ status: "failed", reason: expect.stringMatching(/does not support/) });
      expect(request).toHaveBeenCalledOnce();
    }
    const { request } = gitRequests();
    expect(await detectDockerfile({ url: "https://code.example.org/repo", branch: "missing" }, request)).toEqual({ status: "failed", reason: "repository branch was not found" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rejects credential, private-address, invalid branch and unsafe path input before HTTP", async () => {
    const request = scripted([]);
    for (const url of ["file:///etc/passwd", "ssh://git@host/repo", "https://user:secret@github.com/org/repo", "http://localhost/repo", "http://127.1/repo", "http://[::ffff:127.0.0.1]/repo", "https://host/repo?secret=abc"]) {
      expect(await detectDockerfile({ url }, request)).toMatchObject({ status: "failed" });
    }
    expect(await detectDockerfile({ url: "https://code.example.org/repo", branch: "main\nwant bad" }, request)).toMatchObject({ status: "failed" });
    expect(await detectDockerfile({ url: "https://code.example.org/repo", buildPath: "../../etc" }, request)).toMatchObject({ status: "failed" });
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds provider responses and Dockerfile contents", async () => {
    const oversized = scripted([{ body: Buffer.alloc(128 * 1024 + 1) }]);
    expect(await detectDockerfile({ url: "https://github.com/org/repo" }, oversized)).toMatchObject({ status: "failed", reason: expect.stringContaining("size limit") });
    const request = scripted([{ body: Buffer.alloc(64 * 1024 + 1, "a") }]);
    expect(await detectDockerfile({ url: "https://gitlab.com/org/repo" }, request)).toMatchObject({ status: "failed", reason: expect.stringContaining("64 KiB") });
  });

  it("rejects malformed API content and enforces a cumulative transfer bound", async () => {
    const invalid = scripted([{ body: JSON.stringify({ type: "file", encoding: "base64", size: 4, content: "!!!!" }) }]);
    expect(await detectDockerfile({ url: "https://github.com/org/repo" }, invalid)).toEqual({ status: "failed", reason: "invalid repository API response" });
    const { request: normal } = gitRequests();
    let calls = 0;
    const request: GitHttpRequest = (url, opts) => {
      if (++calls < 3) return normal(url, opts);
      expect(opts.maxBytes).toBeLessThan(8 * 1024 * 1024);
      return Promise.resolve({ url, status: 200, body: Buffer.alloc(8 * 1024 * 1024) });
    };
    expect(await detectDockerfile({ url: "https://code.example.org/repo" }, request)).toMatchObject({ status: "failed", reason: expect.stringContaining("size limit") });
  });

  it("aborts the entire operation after eight seconds and never leaks remote errors", async () => {
    vi.useFakeTimers();
    const request: GitHttpRequest = async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("secret host details")), { once: true });
    });
    const result = detectDockerfile({ url: "https://code.example.org/repo" }, request);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await result).toEqual({ status: "failed", reason: "timed out after 8 seconds" });
    const failing = vi.fn<GitHttpRequest>().mockRejectedValue(new Error("password=private-internal-url"));
    expect(await detectDockerfile({ url: "https://github.com/org/repo" }, failing)).toEqual({ status: "failed", reason: "repository request failed" });
  });
});

describe("bounded Git pack reader", () => {
  it("validates checksums and truncated packet framing", () => {
    const { trees } = fixture();
    const corrupted = Buffer.from(trees);
    corrupted[20] ^= 1;
    expect(() => readGitPack(corrupted)).toThrow("invalid Git protocol response");
    for (const value of ["00", "zzzz", "0003", "0010short"]) expect(() => gitPackets(Buffer.from(value))).toThrow();
  });

  it("decodes forward REF_DELTA and backward OFS_DELTA objects", () => {
    const original = Buffer.from("hello");
    const changed = Buffer.from("hello world");
    const delta = Buffer.from([5, 11, 0x90, 5, 6, ...Buffer.from(" world")]);
    const originalEntry = entry(3, original);
    const reference = pack([entry(7, delta, Buffer.from(objectId(3, original), "hex")), originalEntry]);
    expect(readGitPack(reference).get(objectId(3, changed))?.data).toEqual(changed);
    expect(originalEntry.length).toBeLessThan(128);
    const offset = pack([originalEntry, entry(6, delta, Buffer.from([originalEntry.length]))]);
    expect(readGitPack(offset).get(objectId(3, changed))?.data).toEqual(changed);
  });

  it("rejects thin packs, invalid deltas, inflated size mismatches and decompression bombs", () => {
    expect(() => readGitPack(pack([entry(7, Buffer.from([1, 1, 1, 97]), Buffer.alloc(20))]))).toThrow();
    const base = Buffer.from("hello");
    const broken = Buffer.from([5, 1, 0x91, 99, 1]);
    expect(() => readGitPack(pack([entry(3, base), entry(7, broken, Buffer.from(objectId(3, base), "hex"))]))).toThrow();
    const bomb = Buffer.concat([Buffer.from([0x31]), deflateSync(Buffer.alloc(1024 * 1024))]);
    expect(() => readGitPack(pack([bomb]))).toThrow();
    const oversized = Buffer.concat([Buffer.from([0xb0, 0x80, 0x80, 0x08]), deflateSync(Buffer.alloc(0))]);
    expect(() => readGitPack(pack([oversized]))).toThrow();
  });

  it("requires tree/commit objects and never traverses a submodule", () => {
    const { trees, commitId } = fixture({ mode: "160000" });
    expect(findGitFile(readGitPack(trees), commitId, "Dockerfile/nested")).toBeUndefined();
    expect(() => findGitFile(new Map(), commitId, "Dockerfile")).toThrow();
  });
});
