import { closeFolder, openFolder, openFolders, suggestFolders } from "@/agent/lib/assistant/folders";
import type { FolderDoors } from "@/agent/lib/assistant/types";
import { actAs } from "@/agent/lib/core/actor";
import { answer, bodyOf, forOwner, nameOfOwner, Refusal } from "@/agent/lib/core/route";
import { getSettings } from "@/agent/lib/core/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const doors = (): FolderDoors => ({ folders: openFolders(), internet: getSettings("assistant").internet });

/** `?suggest=1`: folders of this computer to choose from. */
export const GET = (request: Request) => forOwner(request, async () =>
  answer(new URL(request.url).searchParams.has("suggest") ? { suggestions: await suggestFolders() } : doors()));

/** `{ "path": "/home/sam/Documents", "write": false }` opens a folder, or changes what may be done in it. */
export const POST = (request: Request) => forOwner(request, async (owner) => {
  const { path, write } = await bodyOf(request);
  if (typeof path !== "string" || !path.trim()) throw new Refusal("Write the whole path of the folder, such as /home/sam/Documents.");
  await actAs({ kind: "owner", name: nameOfOwner(owner) }, () => openFolder(path, write === true));
  return answer(doors());
});

/** `?name=Documents` */
export const DELETE = (request: Request) => forOwner(request, async (owner) => {
  await actAs({ kind: "owner", name: nameOfOwner(owner) }, () => closeFolder(new URL(request.url).searchParams.get("name") ?? ""));
  return answer(doors());
});
