/** The one folder that survives updates: the `switchyard-data` volume. */
import "server-only";
import path from "node:path";

export function dataDir(): string {
  const explicit = process.env.SWITCHYARD_DATA_DIR?.trim();
  if (explicit) return explicit;
  // The CLI has pointed at the volume through this file's name since 0.2.0.
  const file = process.env.SWITCHYARD_AGENT_KEY_FILE?.trim();
  return file ? path.dirname(file) : path.join(/*turbopackIgnore: true*/ process.cwd(), "data");
}
