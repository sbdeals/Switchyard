import "server-only";
import { actAs, SYSTEM } from "../core/actor";

/** Again and again, as Switchyard itself, and never twice at once. What fails is said once, not every time. */
export function every(ms: number, what: string, work: () => void | Promise<void>): void {
  let complained = false;
  const turn = async () => {
    try {
      await actAs(SYSTEM, async () => work());
      complained = false;
    } catch (error) {
      if (!complained) console.warn(`[watch] ${what}:`, error instanceof Error ? error.message : error);
      complained = true;
    }
    setTimeout(() => void turn(), ms).unref();
  };
  void turn();
}
