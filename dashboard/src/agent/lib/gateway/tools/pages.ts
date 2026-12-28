/**
 * A simple page or small website, online in a second: a small web server that
 * shows files kept in Switchyard. Changing the text needs no new deployment.
 */
import "server-only";
import { all, run } from "../../core/db";
import { Refusal } from "../../core/route";
import type { Actor } from "../../core/types";
import { createMount, readMounts, removeMount, updateMount, type Application, type Mount, type Service } from "../../dokploy";
import { waitForPage } from "../../watch/page-check";
import { deployAndCheck } from "../deploy";
import { withLoss } from "../losing";
import { addImageApp, earlierApp, placeForNewApp, planForNewApp } from "../new-app";
import { framed } from "../page-frame";
import { reachOf, reachWords } from "../places";
import { tool } from "../registry";
import { isSecret } from "../source";
import type { PlanWithStamp, ToolContext, ToolResult } from "../types";
import { domainsOf, forgetWorkspace, targetOf } from "../workspace";

const ROOT = "/usr/share/nginx/html/";
export const PAGE_FILE = `${ROOT}index.html`;
export const PAGE_IMAGE = "nginx:alpine";
const KEPT = 20;

/** The files of an app are those of a page that was put online here. */
export const isPage = (mounts: readonly Mount[]): boolean => mounts.some(({ type, mountPath }) => type === "file" && mountPath === PAGE_FILE);

type Files = Record<string, string>;
const filesOf = (mounts: readonly Mount[]) => new Map(mounts.filter(({ type, mountPath }) => type === "file" && mountPath.startsWith(ROOT))
  .map((mount) => [mount.mountPath.slice(ROOT.length), mount]));
const textsOf = (mounts: readonly Mount[]): Files => Object.fromEntries([...filesOf(mounts)].map(([name, { content }]) => [name, content ?? ""]));
/** The same files are the same version, in whatever order they come. */
const written = (files: Files) => JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))));

function checkFiles(name: string, html: string, extra: Files = {}): Files {
  if (!/<[a-z!][^>]*>/i.test(html)) throw new Refusal("html has to be a whole web page, starting with <!doctype html>.");
  for (const file of Object.keys(extra)) {
    if (!/^(?:[\w-]+\/){0,3}[\w-]+\.(?:html|css|js|mjs|json|svg|txt|xml|webmanifest)$/.test(file)) {
      throw new Refusal(`"${file.slice(0, 80)}" can't be one of the files. Use names like style.css or about.html.`);
    }
  }
  const files = { ...extra, "index.html": framed(html, name.trim()) };
  for (const [file, text] of Object.entries(files)) {
    if (isSecret(file, Buffer.from(text))) throw new Refusal(`"${file}" looks like it has a password or a private key in it, and a page is for everybody who opens it. Leave it out.`);
  }
  return files;
}

interface Version { files: string; created_at: number }
/** Newest first. The newest is what is online now, unless somebody has changed it by hand since. */
export const pageVersions = (appId: string): Version[] => all<Version>("SELECT files, created_at FROM page_versions WHERE app_id = ? ORDER BY created_at DESC, rowid DESC", appId);

/** The last one that is another one than what is there now. */
export function pageBefore(appId: string, mounts: readonly Mount[]): { files: Files; at: number } | null {
  const now = written(textsOf(mounts));
  const before = pageVersions(appId).find(({ files }) => files !== now);
  return before ? { files: JSON.parse(before.files) as Files, at: before.created_at } : null;
}

function keepVersion(appId: string, files: Files): void {
  const text = written(files);
  if (pageVersions(appId)[0]?.files === text) return;
  run("INSERT INTO page_versions (app_id, files, created_at) VALUES (?, ?, ?)", appId, text, Date.now());
  run("DELETE FROM page_versions WHERE app_id = ? AND rowid NOT IN (SELECT rowid FROM page_versions WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)", appId, appId, KEPT);
}

/** The text of a file changes at once. A file that is new or gone needs a new start. */
export function needsStart(mounts: readonly Mount[], files: Readonly<Files>): boolean {
  const there = filesOf(mounts), names = Object.keys(files);
  return names.length !== there.size || names.some((name) => !there.has(name));
}

/** Writes the files into the running page. */
async function writeFiles(service: Service, files: Files, mounts: readonly Mount[]): Promise<void> {
  const there = filesOf(mounts);
  for (const [name, content] of Object.entries(files)) {
    const mount = there.get(name);
    if (!mount) {
      await createMount({ serviceType: "application", serviceId: service.id, type: "file", filePath: name, mountPath: `${ROOT}${name}`, content });
    } else if (mount.content !== content) {
      await updateMount(mount.mountId, { type: "file", filePath: mount.filePath ?? name, mountPath: mount.mountPath, content });
    }
  }
  for (const [name, mount] of there) {
    if (!Object.hasOwn(files, name)) await removeMount(mount.mountId);
  }
  forgetWorkspace();
}

async function findPage({ name, project }: PageInput, actor: Actor): Promise<{ service: Application; mounts: Mount[] } | null> {
  const service = await earlierApp(name, project, actor);
  if (!service) return null;
  const mounts = service.kind === "application" ? await readMounts("application", service.id) : [];
  if (service.kind === "application" && isPage(mounts)) return { service, mounts };
  throw new Refusal(`"${service.name}" already exists and is not a simple page. Choose another name for the page.`);
}

/** Put other files into a page that is already online. Also used to go back to an earlier version. */
export async function changePage(service: Application, mounts: readonly Mount[], files: Files, context: ToolContext, done: string): Promise<ToolResult> {
  // Somebody may have written it by hand, or changed it since: that can come back, too.
  keepVersion(service.id, textsOf(mounts));
  await writeFiles(service, files, mounts);
  keepVersion(service.id, files);
  if (needsStart(mounts, files)) return deployAndCheck(service, context, { title: `${done} ${service.name}` });
  const target = targetOf(service);
  const [address] = domainsOf(service);
  if (!address) return { ok: true, target, summary: `${done} ${service.name}`, text: `DONE. ${service.name} has the new text, but no address.` };
  const page = await waitForPage(address, { forMs: 30_000 });
  return page.ok
    ? { ok: true, target, summary: `${done} ${service.name}: it opens at ${address.host}`, text: `DONE. ${page.url} opens and shows the new page${page.title ? `, “${page.title}”` : ""}.` }
    : { ok: false, target, summary: `${done} ${service.name}, but its page ${page.words}`, text: `NOT WORKING: ${page.url} ${page.words}. Use check_app to find out why.` };
}

interface PageInput { name: string; html: string; files?: Files; project?: string }

export const publishPage = tool<PageInput>({
  name: "publish_page", title: "Put a web page online", risk: "danger",
  description: "Deploys a web page or small static website, or replaces one you put online before. Give the whole page as html.",
  input: {
    type: "object", required: ["name", "html"],
    properties: {
      name: { type: "string", description: "Short name", maxLength: 60 },
      html: { type: "string", description: "From <!doctype html> to </html>, styles inside", maxLength: 400_000 },
      files: { type: "object", additionalProperties: { type: "string" }, description: "More text files: {\"style.css\": \"...\"}", maxLength: 400_000 },
      project: { type: "string", description: "Leave it out for the usual one", maxLength: 80 },
    },
  },
  doing: ({ name }) => `Putting “${name}” online`,
  async plan(input, { actor }) {
    const { name, html, files, project } = input;
    const wanted = checkFiles(name, html, files);
    const existing = await findPage(input, actor);
    if (existing) {
      const { service, mounts } = existing;
      const [address] = domainsOf(service);
      const plan: PlanWithStamp = {
        title: `Change the page “${service.name}”`, target: targetOf(service), risk: "change", verb: "Change it",
        lines: ["Replace its text with the new version", "Keep the old version, so that it can come back", ...(address ? [reachWords[reachOf(address.host)]] : [])],
      };
      return needsStart(mounts, wanted) ? withLoss(service, "deploy", plan) : plan;
    }
    return planForNewApp({ name, project, actor, what: "Put a simple web page online" });
  },
  async run(input, context) {
    const { name, html, files: extra, project } = input;
    const files = checkFiles(name, html, extra);
    const existing = await findPage(input, context.actor);
    if (existing) return changePage(existing.service, existing.mounts, files, context, "Changed");
    const place = await placeForNewApp(project, context.actor);
    return addImageApp({
      name: name.trim(), image: PAGE_IMAGE, port: 80, environmentId: place.environmentId, title: `Put ${name.trim()} online`,
      before: async (service) => { await writeFiles(service, files, []); keepVersion(service.id, files); },
    }, context);
  },
});
