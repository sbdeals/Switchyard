import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

// The CLI mounts the directory containing the agent key on the data volume.
export function metadataDirectory(name: string): string {
  const file = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim();
  // Next traces the scheduler separately from route exclusions. Never include
  // a builder's runtime volume in the standalone instrumentation bundle.
  const root = file ? path.dirname(file) : path.join(/* turbopackIgnore: true */ process.cwd(), "data");
  return path.join(/* turbopackIgnore: true */ root, name);
}

// Share locks across route bundles and hot reloads in the dashboard process.
const runtime = globalThis as unknown as { __switchyardMetadataLocks?: Map<string, Promise<void>> };
const locks = runtime.__switchyardMetadataLocks ??= new Map<string, Promise<void>>();

export async function exclusive<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(file) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(file, current);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (locks.get(file) === current) locks.delete(file);
  }
}

export async function writeMetadata(file: string, state: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
