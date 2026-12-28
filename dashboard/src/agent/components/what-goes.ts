import { whatGetsLostAction } from "@/agent/lib/client-actions";

/**
 * What each of these apps has saved outside of its storage, for the question
 * before they are deleted: that goes with them. Apps without such a thing are
 * left out. If nobody can find out, the question says that.
 */
export async function whatGoes(ids: readonly string[]): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const look = await whatGetsLostAction([...ids], "remove").catch(() => null);
  return look?.ok ? look.loses : Object.fromEntries(ids.map((id) => [id, "Whatever it has saved outside of its storage"]));
}

/** The same with the name of the app, where several stand in one list. */
export const goesWith = (name: string, words: string): string => words.replace(/^(What|Whatever) it /, `$1 “${name}” `);
