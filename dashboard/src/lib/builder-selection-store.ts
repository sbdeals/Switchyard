import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BuilderSelection } from "./builder-selection";

// Server startup, the API and the assistant may load separate copies of this module.
const runtime = globalThis as typeof globalThis & {
  __switchyardBuilders?: { failures: Map<string, BuilderSelection>; locks: Map<string, Promise<unknown>> };
};
const { failures: transientFailures, locks } = runtime.__switchyardBuilders ??= {
  failures: new Map<string, BuilderSelection>(),
  locks: new Map<string, Promise<unknown>>(),
};

export function rememberBuilderFailure(id: string, selection: BuilderSelection): void {
  transientFailures.set(selectionFile(id), selection);
}

// Mount this directory for provenance across container replacements. If it is
// lost, unknown applications are treated as chosen, never silently re-detected.
function selectionFile(id: string): string {
  // CLI-managed dashboards keep their files in this file's folder, /app/data.
  const dataDirectory = process.env.SWITCHYARD_AGENT_KEY_FILE
    ? dirname(process.env.SWITCHYARD_AGENT_KEY_FILE) : join(homedir(), ".switchyard");
  const directory = process.env.SWITCHYARD_BUILDER_STATE_DIR || join(dataDirectory, "builders");
  const key = createHash("sha256").update(`${process.env.DOKPLOY_URL ?? "http://localhost:3000"}\0${id}`).digest("hex");
  return join(/*turbopackIgnore: true*/ directory, `${key}.json`);
}

export async function readBuilderSelection(id: string): Promise<BuilderSelection | undefined> {
  const transient = transientFailures.get(selectionFile(id));
  try {
    const text = await readFile(/*turbopackIgnore: true*/ selectionFile(id), "utf8");
    if (text.length > 4096) return transient;
    const value = JSON.parse(text) as BuilderSelection;
    if ((value.mode !== "auto" && value.mode !== "chosen") || typeof value.buildType !== "string") return transient;
    // A durable choice from another process must beat this process's older,
    // temporary storage-failure note.
    return value.mode === "chosen" ? value : transient ?? value;
  } catch {
    return transient;
  }
}

export async function writeBuilderSelection(id: string, selection: BuilderSelection): Promise<void> {
  const file = selectionFile(id);
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify(selection), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
    transientFailures.delete(file);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

// Keep an in-flight auto-detection from racing an explicit Build-tab save.
export async function withBuilderLock<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  locks.set(id, next);
  try { return await next; }
  finally { if (locks.get(id) === next) locks.delete(id); }
}
