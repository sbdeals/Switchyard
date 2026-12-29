/** Where copies go. */
import "server-only";
import Docker from "dockerode";
import { overlap } from "../assistant/folder-paths";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" });
const USUAL = "/var/lib/switchyard/backups";
/** Where Docker runs in a small computer of its own, as on a Mac, no folder of that one would last. */
const VOLUME = "switchyard-backups";
/** Copies in here would copy themselves, or be gone after a restart. */
const NEVER = /^\/(etc|proc|sys|dev|run|tmp|boot|bin|sbin|lib|lib64|usr|var\/run|var\/lib\/(docker|containerd|dokploy))(\/|$)/;
const WINDOWS = /^([a-z]):[\\/]/i;

export interface Where { /** For Docker. */ source: string; /** For the owner. */ shown: string; chosen: boolean; hidden: boolean }

const g = globalThis as unknown as { __switchyardDesktop?: boolean };
export async function onDockerDesktop(): Promise<boolean> {
  return (g.__switchyardDesktop ??= ((await docker.info()) as { OperatingSystem?: string }).OperatingSystem === "Docker Desktop");
}

export async function placeOf(folder: string): Promise<Where> {
  if (!folder) {
    const hidden = await onDockerDesktop();
    return { source: hidden ? VOLUME : USUAL, shown: hidden ? VOLUME : USUAL, chosen: false, hidden };
  }
  const [, drive] = WINDOWS.exec(folder) ?? [];
  const source = drive ? `/run/desktop/mnt/host/${drive.toLowerCase()}/${folder.slice(3).replaceAll("\\", "/")}` : folder;
  return { source, shown: folder, chosen: true, hidden: false };
}

/** What the owner typed, tidied up. "" is the usual place. */
export function checkFolder(typed: string): string {
  const folder = tidied(typed);
  const { name, folders } = getSettings("assistant");
  const open = folder && folders.find((one) => overlap(one.path, folder));
  if (open) throw new Refusal(`${name} can read ${open.path}, and all of your passwords are in the backups. Choose another folder for them, or close that one for ${name} first.`);
  return folder;
}

function tidied(typed: string): string {
  const text = typed.trim();
  if (!text) return "";
  if (text.length > 500 || /[\u0000-\u001f]/.test(text) || /(^|[\\/])\.\.([\\/]|$)/.test(text)) throw new Refusal("Switchyard can't use this path. Copy it from your file manager.");
  if (WINDOWS.test(text)) {
    const path = `${text[0].toUpperCase()}:\\${text.slice(3).split(/[\\/]+/).filter(Boolean).join("\\")}`;
    if (path.length <= 3 || /^C:\\Windows(\\|$)/i.test(path)) throw new Refusal("Make a folder for the copies first, and give its path.");
    return path;
  }
  if (!text.startsWith("/")) throw new Refusal("Give the whole path of the folder, from its beginning, like /mnt/usb-disk/copies.");
  const path = `/${text.split("/").filter(Boolean).join("/")}`;
  if (path === USUAL) return "";
  if (path === "/" || NEVER.test(path)) throw new Refusal("This folder belongs to the computer itself. Take one of your own, best on another disk.");
  return path;
}
