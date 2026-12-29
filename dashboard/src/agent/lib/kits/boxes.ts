import "server-only";
import { removeBox } from "../containers";
import type { PartId } from "./catalogue";

type KitBox = `switchyard-kit-${PartId | "look" | "upload"}`;
const g = globalThis as unknown as { __switchyardKitBoxes?: Map<KitBox, Promise<void>> };

/**
 * A kit can run before the first Wake up. Whichever comes first, startup or
 * first use, clears the previous process's helper. Both wait for the same
 * removal so a late startup never tears down a helper already in use.
 */
export function clearPreviousBox(name: KitBox): Promise<void> {
  const boxes = (g.__switchyardKitBoxes ??= new Map());
  const previous = boxes.get(name);
  if (previous) return previous;
  const clearing = removeBox(name).catch((error) => {
    boxes.delete(name);
    throw error;
  });
  boxes.set(name, clearing);
  return clearing;
}
