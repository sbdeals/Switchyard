import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { detectDockerfile, resolveDefaultGitBranch } from "./dockerfile-detection";
import { gitPacket } from "./dockerfile-git-protocol";
import type { GitHttpRequest } from "./dockerfile-git-http";

const packets = (...values: string[]) => Buffer.concat([...values.map(gitPacket), Buffer.from("0000")]);
const oid = "a".repeat(40);
const capabilities = packets("version 2\n", "ls-refs\n");

function scripted(responses: { status?: number; body?: Buffer | string; url?: string }[]) {
  return vi.fn<GitHttpRequest>(async (url) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected extra request");
    return {
      url: response.url ? new URL(response.url) : url,
      status: response.status ?? 200,
      body: Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body ?? ""),
    };
  });
}

afterEach(() => vi.useRealTimers());

describe("default Git branch resolution", () => {
  it("reads GitHub's default_branch instead of assuming main", async () => {
    const request = scripted([{ body: JSON.stringify({ default_branch: "master" }) }]);
    expect(await resolveDefaultGitBranch("https://github.com/traefik/whoami.git", request)).toEqual({ status: "resolved", branch: "master" });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0].href).toBe("https://api.github.com/repos/traefik/whoami");
    expect(request.mock.calls[0][1].headers).not.toHaveProperty("Authorization");
  });

  it.each(["master", "release/stable", "feature/日本語"])("reads HEAD symrefs on custom hosts without requiring fetch capabilities: %s", async (branch) => {
    const request = scripted([
      { body: capabilities },
      { body: packets(`${oid} HEAD symref-target:refs/heads/${branch}\n`) },
    ]);
    expect(await resolveDefaultGitBranch("https://code.example.org/team/repo.git", request)).toEqual({ status: "resolved", branch });
    expect(request.mock.calls).toHaveLength(2);
    expect(request.mock.calls[0][0].href).toBe("https://code.example.org/team/repo.git/info/refs?service=git-upload-pack");
    expect(request.mock.calls[1][0].href).toBe("https://code.example.org/team/repo.git/git-upload-pack");
    const command = request.mock.calls[1][1].body?.toString();
    expect(command).toContain("command=ls-refs\n");
    expect(command).toContain("symrefs\n");
    expect(command).toContain("ref-prefix HEAD\n");
    expect(command).not.toContain("fetch");
  });

  it("keeps a safely followed discovery redirect for the HEAD RPC", async () => {
    const request = scripted([
      { body: capabilities, url: "https://code.example.org/canonical/repo.git/info/refs?service=git-upload-pack" },
      { body: packets(`${oid} HEAD symref-target:refs/heads/master\n`) },
    ]);
    expect(await resolveDefaultGitBranch("https://code.example.org/team/repo", request)).toEqual({ status: "resolved", branch: "master" });
    expect(request.mock.calls[1][0].href).toBe("https://code.example.org/canonical/repo.git/git-upload-pack");
  });

  it("supports SHA-256 repository HEAD responses", async () => {
    const request = scripted([
      { body: packets("version 2\n", "ls-refs\n", "object-format=sha256\n") },
      { body: packets(`${"b".repeat(64)} HEAD symref-target:refs/heads/master\n`) },
    ]);
    expect(await resolveDefaultGitBranch("https://code.example.org/repo", request)).toEqual({ status: "resolved", branch: "master" });
    expect(request.mock.calls[1][1].body?.toString()).toContain("object-format=sha256\n");
  });

  it.each([403, 404, 429, 500])("falls back to unauthenticated HEAD discovery when GitHub returns %s", async (status) => {
    const request = scripted([
      { status, body: "private remote details" },
      { body: capabilities },
      { body: packets(`${oid} HEAD symref-target:refs/heads/master\n`) },
    ]);
    expect(await resolveDefaultGitBranch("https://github.com/traefik/whoami.git", request)).toEqual({ status: "resolved", branch: "master" });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[1][0].hostname).toBe("github.com");
  });

  it.each([undefined, null, "", "HEAD", "-main", "main\nwant secret", "main..secret", "main.lock", "refs/heads/master"])("rejects invalid GitHub default branches: %s", async (branch) => {
    const request = scripted([{ body: JSON.stringify({ default_branch: branch }) }]);
    expect(await resolveDefaultGitBranch("https://github.com/org/repo", request)).toEqual({ status: "failed", reason: "invalid repository default branch" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("fails safely on malformed API JSON and null metadata", async () => {
    expect(await resolveDefaultGitBranch("https://github.com/org/repo", scripted([{ body: "private malformed body" }]))).toEqual({ status: "failed", reason: "invalid repository API response" });
    expect(await resolveDefaultGitBranch("https://github.com/org/repo", scripted([{ body: "null" }]))).toEqual({ status: "failed", reason: "invalid repository default branch" });
  });

  it.each([
    [`${oid} refs/heads/master\n`, "repository default branch was not found"],
    [`${oid} HEAD\n`, "repository HEAD does not identify a default branch"],
    [`${oid} HEAD symref-target:refs/tags/v1\n`, "repository HEAD does not identify a default branch"],
    [`${oid} HEAD symref-target:refs/heads/main symref-target:refs/heads/master\n`, "repository HEAD does not identify a default branch"],
    [`${oid} HEAD symref-target:refs/heads/../bad\n`, "invalid repository default branch"],
    [`${oid} HEAD symref-target:refs/heads/\n`, "invalid repository default branch"],
    ["invalid-object-id HEAD symref-target:refs/heads/master\n", "repository default branch was not found"],
  ])("rejects absent or invalid HEAD symrefs: %s", async (head, reason) => {
    const request = scripted([{ body: capabilities }, { body: packets(head) }]);
    expect(await resolveDefaultGitBranch("https://code.example.org/repo", request)).toEqual({ status: "failed", reason });
  });

  it("rejects old protocols, malformed packets and inaccessible refs", async () => {
    expect(await resolveDefaultGitBranch("https://code.example.org/repo", scripted([{ body: packets("version 1\n") }]))).toEqual({ status: "failed", reason: "Git host does not support protocol v2" });
    expect(await resolveDefaultGitBranch("https://code.example.org/repo", scripted([{ body: capabilities }, { body: "0010short" }]))).toEqual({ status: "failed", reason: "invalid Git protocol response" });
    expect(await resolveDefaultGitBranch("https://code.example.org/repo", scripted([{ body: capabilities }, { status: 403 }]))).toEqual({ status: "failed", reason: "repository default branch could not be read" });
  });

  it("retains URL validation and never leaks remote errors", async () => {
    const request = scripted([]);
    expect(await resolveDefaultGitBranch("https://user:secret@github.com/org/repo", request)).toMatchObject({ status: "failed" });
    expect(request).not.toHaveBeenCalled();
    const failing = vi.fn<GitHttpRequest>().mockRejectedValue(new Error("password=private-host"));
    expect(await resolveDefaultGitBranch("https://github.com/org/repo", failing)).toEqual({ status: "failed", reason: "repository request failed" });
  });

  it.each([
    ["https://github.com/org/repo", [{ body: Buffer.alloc(256 * 1024 + 1) }]],
    ["https://code.example.org/repo", [{ body: Buffer.alloc(64 * 1024 + 1) }]],
    ["https://code.example.org/repo", [{ body: capabilities }, { body: Buffer.alloc(64 * 1024 + 1) }]],
  ])("bounds metadata, discovery and HEAD response sizes: %s", async (url, responses) => {
    expect(await resolveDefaultGitBranch(url, scripted(responses))).toEqual({ status: "failed", reason: "repository response exceeded the size limit" });
  });

  it("shares the remaining deadline with Dockerfile detection", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 8000;
    const request = vi.fn<GitHttpRequest>(async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 6000));
      return { url, status: 200, body: Buffer.from(JSON.stringify({ default_branch: "master" })) };
    });
    const branch = resolveDefaultGitBranch("https://github.com/org/repo", request, deadline);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await branch).toEqual({ status: "resolved", branch: "master" });
    const waiting: GitHttpRequest = async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("secret timeout details")), { once: true });
    });
    const detection = detectDockerfile({ url: "https://github.com/org/repo", branch: "master" }, waiting, deadline);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await detection).toEqual({ status: "failed", reason: "timed out after 8 seconds" });
  });

  it("caps supplied deadlines at eight seconds and skips HTTP after expiration", async () => {
    vi.useFakeTimers();
    const waiting: GitHttpRequest = async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("secret timeout details")), { once: true });
    });
    const branch = resolveDefaultGitBranch("https://code.example.org/repo", waiting, Date.now() + 60000);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await branch).toEqual({ status: "failed", reason: "timed out after 8 seconds" });
    const request = scripted([]);
    expect(await resolveDefaultGitBranch("https://github.com/org/repo", request, Date.now() - 1)).toEqual({ status: "failed", reason: "timed out after 8 seconds" });
    expect(request).not.toHaveBeenCalled();
  });
});
