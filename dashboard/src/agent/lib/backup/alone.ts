/** What apps have saved is moved by one at a time: the copies (work.ts), and a folder that gets storage of its own (../storage.ts). */
import "server-only";
import { Refusal } from "../core/route";

const g = globalThis as unknown as { __switchyardMoving?: { busy: string | null } };
const shared = (g.__switchyardMoving ??= { busy: null });

/** What is going on, as a sentence. */
export const busyWith = (): string => shared.busy ?? "";
export const isBusy = (): boolean => shared.busy !== null;

export const refuseIfBusy = () => { if (shared.busy) throw new Refusal(`${shared.busy} Try again when that is done.`, 409); };

export async function alone<T>(busy: string, work: () => Promise<T>): Promise<T> {
  refuseIfBusy();
  shared.busy = busy;
  try {
    return await work();
  } finally {
    shared.busy = null;
  }
}
