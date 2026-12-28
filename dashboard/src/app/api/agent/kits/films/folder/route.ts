import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { addFilmFolder, dropFilmFolder } from "@/agent/lib/kits/films-in";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `{ "path": "/home/sam/Videos" }` shows the films in a folder of this computer. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { path } = await bodyOf(request);
  if (typeof path !== "string" || !path.trim()) throw new Refusal("Write the whole path of the folder, such as /home/sam/Videos.");
  return answer({ job: addFilmFolder(path, { kind: "owner", name: nameOfOwner(owner) }) }, 202);
});

/** `{ "name": "Videos" }` stops showing them. */
export const DELETE = (request: Request) => forOwner(request, async (owner) =>
  answer({ job: dropFilmFolder(String((await bodyOf(request)).name), { kind: "owner", name: nameOfOwner(owner) }) }, 202));
