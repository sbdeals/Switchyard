import { notesNow, putNotesBack } from "@/agent/lib/backup/notes";
import { isOwner } from "@/agent/lib/core/owner";
import { answer, bodyOf, forOwner, forPerson, Refusal } from "@/agent/lib/core/route";

/** What is wrong with Switchyard's own notes, and from where they can come back. */
export const GET = (request: Request) => forPerson(request, async (person) => answer(await notesNow(isOwner(person))));

/** Puts only them back. If that works, Switchyard starts anew. */
export const POST = (request: Request) => forOwner(request, async () => {
  const { copy } = await bodyOf(request);
  if (typeof copy !== "string") throw new Refusal("Say which copy they should come from.");
  putNotesBack(copy);
  return answer({}, 202);
});
