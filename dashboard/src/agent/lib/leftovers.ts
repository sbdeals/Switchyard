/**
 * What Switchyard itself keeps of an app, so that it can go back: the folders it was made from, and the text of its pages.
 * It is in every copy, too. Once the app is gone, nobody needs it, and it can be full of things that were to be deleted.
 */
import "server-only";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { isBusy } from "./backup/alone";
import { dataDir } from "./core/data-dir";
import { all, run } from "./core/db";
import { readProjects } from "./walls/projects";

/** The folders of an app, packed. Without an id: the ones of all apps. */
export const shelf = (appId = ""): string => path.join(/*turbopackIgnore: true*/ dataDir(), "folders", appId);

/** An app can be deleted anywhere: by an assistant, on its page, with its project, or in Dokploy. */
export async function clearLeftovers(): Promise<void> {
  // They are being copied, or have only just been put back.
  if (isBusy()) return;
  // Before the look at what is there: an app that is made just now would seem to be gone.
  const folders = await readdir(/*turbopackIgnore: true*/ shelf()).catch(() => []);
  const pages = all<{ app_id: string }>("SELECT DISTINCT app_id FROM page_versions");
  if (!folders.length && !pages.length) return;
  const there = new Set((await readProjects()).flatMap(({ apps }) => apps.map(({ id }) => id)));
  for (const id of folders) if (!there.has(id)) await rm(shelf(id), { recursive: true, force: true });
  for (const { app_id } of pages) if (!there.has(app_id)) run("DELETE FROM page_versions WHERE app_id = ?", app_id);
}
