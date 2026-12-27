import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolRedactor } from "../../context-graph/redact";
import type { ToolContext, ToolInput } from "./contract";
import { fileTools, ownerFileStamp } from "./files";
import { ownerFolderStamp, ownerFolders, readOwnerBytes, readOwnerIgnoreFile, resolveOwnerPath, saveOwnerBytes } from "./owner-paths";

vi.mock("server-only", () => ({}));
const runner = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: runner }));

let root: string, shared: string, other: string, ctx: ToolContext;
const scope = { projectId: "p", organizationId: "org" };
const grant = () => ({ ...scope, name: "Docs", path: shared, write: true });
const configure = (...folders: object[]) => vi.stubEnv("AGENT_OWNER_FOLDERS", JSON.stringify(folders));
const run = (name: string, input: ToolInput, changes: Partial<ToolContext> = {}) => fileTools[name](input, { ...ctx, ...changes });
const read = (file: string) => run("read_owner_file", { file });
const save = (file: string, text = "new") => run("save_owner_file", { file, text });
const tidy = (move: Record<string, string>, trash: string[] = []) => run("tidy_owner_files", { move, trash });
const copy = async (file: string) => {
  const result = await run("copy_owner_file", { file });
  expect(result.ok).not.toBe(false);
  return result.text.split("\n").at(-1)!;
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "owner-tools-")));
  shared = join(root, "shared");
  other = join(root, "other");
  await mkdir(shared);
  await mkdir(other);
  await writeFile(join(shared, "sample.txt"), "Sample invoice\nPaid by Müller\nsensitive-value");
  await writeFile(join(other, "outside.txt"), "forbidden text");
  ctx = {
    ...scope, actorId: "operator", sessionId: randomUUID(), callId: "request", role: "owner",
    projectName: "Test", driverId: "local-ollama", signal: new AbortController().signal,
    redact: text => text.replaceAll("sensitive-value", "[MASKED]"),
  } as ToolContext;
  vi.stubEnv("SWITCHYARD_AGENT_DOCUMENT_READER", "");
  configure(grant());
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

describe("operator grants", () => {
  it("lists only exact organization and project matches without server paths", async () => {
    configure(grant(), { ...grant(), name: "Other", projectId: "q", path: other });
    expect((await run("list_owner_files", {})).text).toBe("Docs (read and write)");
    expect(ownerFolders({ ...ctx, organizationId: undefined })).toEqual([]);
    expect(ownerFolders({ ...ctx, organizationId: "elsewhere" })).toEqual([]);
    expect(ownerFolders({ ...ctx, projectId: "missing" })).toEqual([]);
    expect((await read("Other/outside.txt")).ok).toBe(false);
    expect((await read(join(other, "outside.txt"))).text).not.toContain(other);
  });

  it.each(["viewer", "member", "unknown", "editor"] as const)("denies %s access even to read helpers", async role => {
    expect((await run("list_owner_files", {}, { role })).ok).toBe(false);
    await expect(readOwnerBytes({ ...ctx, role }, "Docs/sample.txt")).rejects.toThrow();
    await expect(saveOwnerBytes({ ...ctx, role }, "Docs/save.txt", "data")).rejects.toThrow();
  });

  it("rejects malformed, relative, ambiguous and overlapping grants and protects trusted executables", async () => {
    for (const folders of [
      [{ ...grant(), write: "yes" }], [{ ...grant(), path: "." }],
      [grant(), { ...grant(), path: other }], [grant(), { ...grant(), name: "Nested", path: join(shared, "sub") }],
    ]) {
      configure(...folders);
      expect((await read("Docs/sample.txt")).ok).toBe(false);
    }
    configure(grant());
    for (const key of ["SWITCHYARD_AGENT_CODER_DIR", "SWITCHYARD_AGENT_CLI_DIR", "SWITCHYARD_AGENT_SESSIONS_DIR"]) {
      vi.stubEnv(key, join(shared, "private"));
      expect((await save("Docs/x")).ok).toBe(false);
      vi.stubEnv(key, "");
    }
  });

  it("does not grant itself folder or internet access", async () => {
    configure({ ...grant(), write: undefined });
    expect((await run("ask_for_access", { to: "folder", folder: "Docs", change: true })).text).toContain("No grant changed");
    expect((await run("ask_for_access", { to: "internet" })).text).toContain("No network policy changed");
    expect((await run("ask_for_access", { to: "folder" })).ok).toBe(false);
    expect((await save("Docs/sample.txt")).ok).toBe(false);
    expect((await tidy({}, ["Docs/sample.txt"])).ok).toBe(false);
    expect((await read("Docs/sample.txt")).text).toContain("invoice");
    configure();
    expect((await run("list_owner_files", {})).text).toContain("No folders");
  });

  it.each(["../other/outside.txt", "/absolute", "C:/private", "x\\..\\other", ".env", ".git/config",
    "aux", "foo:bar", "id_rsa", "secret.pem", "name.", "hidden\u202e", "child//file", "credentials.json"])(
    "rejects unsafe path %s", async part => {
      expect((await save("Docs/" + part)).ok).toBe(false);
      expect((await read("Docs/" + part)).ok).toBe(false);
    },
  );

  it("denies linked roots, intermediate directories, linked trash and hard-linked files", async () => {
    const linked = join(shared, "linked");
    await symlink(other, linked, "junction");
    await symlink(other, join(shared, ".switchyard-trash"), "junction");
    await link(join(other, "outside.txt"), join(shared, "hard.txt"));
    expect((await read("Docs/linked/outside.txt")).ok).toBe(false);
    expect((await read("Docs/hard.txt")).ok).toBe(false);
    expect((await save("Docs/linked/new.txt")).ok).toBe(false);
    expect((await save("Docs/hard.txt")).ok).toBe(false);
    expect((await save("Docs/sample.txt")).ok).toBe(false);
    expect((await run("find_owner_files", { words: "forbidden" })).text).toContain("No matches");
    configure({ ...grant(), path: linked });
    expect((await read("Docs/outside.txt")).ok).toBe(false);
    expect(await readdir(other)).toEqual(["outside.txt"]);
    expect(await readFile(join(other, "outside.txt"), "utf8")).toBe("forbidden text");
  });
});

describe("browsing and document data", () => {
  it.each(["local-ollama", "claude-code", "codex-cli", "openai-compatible"] as const)(
    "supports the same files with %s and masks private data", async driverId => {
      ctx.driverId = driverId;
      await writeFile(join(shared, ".hidden"), "sample secret");
      await mkdir(join(shared, "nested"));
      await writeFile(join(shared, "nested", "notes.md"), "reviewed by Müller");
      expect((await run("list_owner_files", { folder: "Docs" })).text).toContain("Docs/nested/");
      const hits = (await run("find_owner_files", { words: "muller reviewed" })).text;
      expect(hits).toContain("Docs/nested/notes.md");
      expect(hits).not.toMatch(/\.hidden|sample\.txt/);
      expect((await read("Docs/sample.txt")).text).toContain("[MASKED]");
      expect((await run("find_owner_files", { words: "sample" })).text).not.toContain("hidden");
    },
  );

  it("paginates text and rejects invalid parts, binary and oversized reads", async () => {
    await writeFile(join(shared, "long.txt"), "x".repeat(5_999) + "sensitive-value ending");
    await writeFile(join(shared, "binary"), Buffer.from([0, 1]));
    const result = await run("read_owner_file", { file: "Docs/long.txt", part: 2 });
    expect(result.text).toContain("part 2 of 2");
    expect(result.text).toContain("ending");
    expect(result.text).not.toContain("ensitive");
    for (const part of [0, 3, 1.5]) expect((await run("read_owner_file", { file: "Docs/long.txt", part })).ok).toBe(false);
    expect((await read("Docs/binary")).ok).toBe(false);
    await expect(readOwnerBytes(ctx, "Docs/long.txt", 10)).rejects.toThrow("size limit");
  });

  it("sends a document to the configured adapter over stdin without arguments from the file path", async () => {
    const executable = join(other, "adapter");
    await writeFile(executable, "test-only placeholder");
    await writeFile(join(shared, "my doc.pdf"), "fake document");
    expect((await read("Docs/my doc.pdf")).text).toContain("SWITCHYARD_AGENT_DOCUMENT_READER");
    vi.stubEnv("SWITCHYARD_AGENT_DOCUMENT_READER", executable);
    const end = vi.fn();
    runner.mockImplementationOnce((_path, _args, _opts, done) => {
      done(null, "invoice output");
      return { stdin: { on: () => ({ end }) } };
    });
    expect((await read("Docs/my doc.pdf")).text).toContain("invoice output");
    expect(runner).toHaveBeenCalledWith(executable, ["pdf"], expect.objectContaining({ shell: false }), expect.any(Function));
    expect(end).toHaveBeenCalledWith(Buffer.from("fake document"));
  });

  it("keeps hidden ignore files available only to the narrow publishing helper", async () => {
    await writeFile(join(shared, ".gitignore"), "output/");
    expect((await read("Docs/.gitignore")).ok).toBe(false);
    expect(await readOwnerIgnoreFile(ctx, "Docs", ".gitignore")).toBe("output/");
    expect(await readOwnerIgnoreFile(ctx, "Docs", ".dockerignore")).toBe("");
    await expect(readOwnerIgnoreFile(ctx, "Docs", ".env" as ".gitignore")).rejects.toThrow();
  });

  it("stops before a cancelled call can read or write", async () => {
    ctx.signal = AbortSignal.abort();
    await expect(save("Docs/missing/child.txt")).rejects.toMatchObject({ name: "AbortError" });
    await expect(read("Docs/sample.txt")).rejects.toMatchObject({ name: "AbortError" });
    expect(await readdir(shared)).toEqual(["sample.txt"]);
  });
});

describe("workspace copies and recoverable changes", () => {
  it("copies a file for this chat and saves the original bytes after a source edit", async () => {
    const ref = await copy("Docs/sample.txt");
    await writeFile(join(shared, "sample.txt"), "edited after copy");
    expect((await read(ref)).text).toContain("invoice");
    for (const change of [{ actorId: "other" }, { sessionId: "other" }, { environmentId: "other" }]) {
      expect((await run("read_owner_file", { file: ref }, change)).ok).toBe(false);
    }
    const result = await run("save_owner_file", { file: "Docs/new/saved.txt", copy_of: ref });
    expect(result.text).toContain("Saved");
    expect(await readFile(join(shared, "new", "saved.txt"), "utf8")).toContain("sensitive-value");
    configure();
    expect((await read(ref)).ok).toBe(false);
  });

  it("copies visible descendants only and expires the copy", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await writeFile(join(shared, ".hidden"), "private");
    const folder = await copy("Docs");
    expect((await read(folder + "/sample.txt")).text).toContain("invoice");
    expect((await read(folder + "/.hidden")).ok).toBe(false);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await read(folder + "/sample.txt")).ok).toBe(false);
  });

  it("retains a usable reference through dashboard redaction and rejects changed copy inputs", async () => {
    ctx.redact = toolRedactor(["sensitive-value"]);
    const name = "copy_owner_file", input = { file: "Docs/sample.txt" };
    const expectedStamp = await ownerFileStamp(name, input, ctx);
    const result = await run(name, input, { expectedStamp });
    const ref = result.text.split("\n").at(-1)!;
    expect((await read(ref)).text).toContain("invoice");
    expect((await read(ref)).text).not.toContain("sensitive-value");
    await writeFile(join(shared, "sample.txt"), "different file data");
    expect((await run(name, input, { expectedStamp })).ok).toBe(false);
  });

  it("rejects host paths, missing data and contradictory copy arguments", async () => {
    const file = "Docs/new";
    for (const input of [{ file }, { file, copy_of: join(other, "outside.txt") }, { file, text: "a", copy_of: "copy:b" }]) {
      expect((await run("save_owner_file", input)).ok).toBe(false);
    }
    expect(await readdir(shared)).toEqual(["sample.txt"]);
  });

  it("keeps a prior version out of the model-visible namespace and supports conditional saves", async () => {
    const before = await readOwnerBytes(ctx, "Docs/sample.txt");
    const saved = await saveOwnerBytes(ctx, "Docs/sample.txt", "fresh", before);
    expect(saved.backup).toContain(".switchyard-trash/");
    expect(await readFile(join(shared, saved.backup!.slice(5)))).toEqual(before);
    expect((await read(saved.backup!)).ok).toBe(false);
    await expect(saveOwnerBytes(ctx, "Docs/sample.txt", "stale", before)).rejects.toThrow("changed");
    await expect(saveOwnerBytes(ctx, "Docs/sample.txt", "overwrite", null)).rejects.toThrow("changed");
    expect((await read("Docs/sample.txt")).text).toContain("fresh");
  });

  it("previews without creating folders and rejects changed files and remapped grants", async () => {
    const name = "save_owner_file";
    const newFile = { file: "Docs/missing/new.txt", text: "new" };
    const expectedStamp = await ownerFileStamp(name, newFile, ctx);
    await ownerFolderStamp(ctx, "Docs/missing");
    expect(await readdir(shared)).toEqual(["sample.txt"]);
    configure({ ...grant(), path: other });
    expect((await run(name, newFile, { expectedStamp })).ok).toBe(false);
    expect(await readdir(other)).toEqual(["outside.txt"]);
    configure(grant());
    const replace = { file: "Docs/sample.txt", text: "new" };
    const stamp = await ownerFileStamp(name, replace, ctx);
    await writeFile(join(shared, "sample.txt"), "new version");
    expect((await run(name, replace, { expectedStamp: stamp })).ok).toBe(false);
    expect((await read(replace.file)).text).toContain("new version");
  });

  it("moves, renames, and retains trashed files for recovery", async () => {
    await mkdir(join(shared, "folder"));
    await writeFile(join(shared, "remove"), "recover me");
    const result = await tidy({ "Docs/sample.txt": "Docs/folder" }, ["Docs/remove"]);
    expect(result.text).toContain("Docs/folder/sample.txt");
    expect(result.text).toContain("Docs/.switchyard-trash/");
    expect((await read("Docs/folder/sample.txt")).text).toContain("invoice");
    expect((await read("Docs/remove")).ok).toBe(false);
    expect((await tidy({ "Docs/folder": "Docs/archive/renamed" })).ok).not.toBe(false);
    expect((await read("Docs/archive/renamed/sample.txt")).text).toContain("invoice");
  });

  it("reverses an earlier move when a subsequent trash operation encounters a junction", async () => {
    await writeFile(join(shared, "remove"), "keep this");
    await symlink(other, join(shared, ".switchyard-trash"), "junction");
    const result = await tidy({ "Docs/sample.txt": "Docs/renamed" }, ["Docs/remove"]);
    expect(result.ok).toBe(false);
    expect((await read("Docs/sample.txt")).text).toContain("invoice");
    expect((await read("Docs/renamed")).ok).toBe(false);
    expect((await read("Docs/remove")).text).toContain("keep this");
    expect(await readdir(other)).toEqual(["outside.txt"]);
  });

  it("prevents collisions and moving protected contents, including directory-wide changes", async () => {
    await mkdir(join(shared, "folder"));
    await writeFile(join(shared, "folder", "AGENTS.md"), "instructions");
    await writeFile(join(shared, "other"), "other");
    for (const name of ["AGENTS.md", "CLAUDE.local.md", "AGENTS.override.md", "SKILL.md"]) {
      expect((await save("Docs/" + name)).ok).toBe(false);
      expect((await tidy({ "Docs/sample.txt": "Docs/" + name })).ok).toBe(false);
    }
    expect((await tidy({}, ["Docs/folder"])).ok).toBe(false);
    expect((await tidy({}, ["Docs"])).ok).toBe(false);
    expect((await tidy({ "Docs/sample.txt": "Docs/t", "Docs/other": "Docs/t" })).ok).toBe(false);
    expect((await tidy({ "Docs/sample.txt": "Docs/other" })).ok).toBe(false);
    expect((await tidy({ "Docs/sample.txt": "Docs/t" }, ["Docs/sample.txt"])).ok).toBe(false);
    expect((await read("Docs/sample.txt")).text).toContain("invoice");
  });

  it("invalidates reviewed moves when a descendant changes and can create authorized coder directories", async () => {
    const path = await resolveOwnerPath(ctx, "Docs/new/sub", "write-directory");
    await writeFile(join(path, "a"), "a");
    const name = "tidy_owner_files", input = { trash: ["Docs/new"] };
    const expectedStamp = await ownerFileStamp(name, input, ctx);
    await writeFile(join(path, "a"), "a changed");
    expect((await run(name, input, { expectedStamp })).ok).toBe(false);
    expect((await read("Docs/new/sub/a")).text).toContain("a changed");
  });
});
