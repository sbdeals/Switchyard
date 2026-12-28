/** Changes to the file of the films app. What the owner wrote into it stays. */
import { dump, load } from "js-yaml";
import { Refusal } from "../core/route";
import { PARTS, type FilmFolder } from "./catalogue";

type Mount = string | { type?: string; source?: string; target?: string };
interface File { services?: Record<string, { volumes?: Mount[]; ports?: unknown[] } | undefined> }

/** Below the films that were put in by hand, so that one library has them all. */
const INSIDE = "/media/Films/";
const DOOR = `${PARTS.films.port}:${PARTS.films.port}`;
const isFolder = (mount: Mount) => typeof mount === "object" && mount.type === "bind" && mount.target?.startsWith(INSIDE);

/** `door`: open the port that televisions use, to everybody in the same network. */
export function filmsFile(text: string, { folders, door }: { folders: readonly FilmFolder[]; door: boolean }): string {
  const file = load(text) as File;
  const app = file?.services?.[PARTS.films.service];
  if (!app) throw new Refusal("The file of Jellyfin was changed so much that Switchyard doesn't find its way in it anymore.");
  const before = JSON.stringify(file);
  app.volumes = [
    ...(app.volumes ?? []).filter((mount) => !isFolder(mount)),
    // Only for reading. A folder that isn't there is an error: Docker would make an empty one otherwise.
    ...folders.map(({ name, path }) => ({ type: "bind", source: path.replaceAll("$", "$$$$"), target: `${INSIDE}${name.replaceAll("$", "$$$$")}`, read_only: true, bind: { create_host_path: false } })),
  ];
  const ports = [...(app.ports ?? []).filter((port) => port !== DOOR), ...(door ? [DOOR] : [])];
  if (ports.length) app.ports = ports;
  else delete app.ports;
  if (JSON.stringify(file) === before) return text;
  return `${/^(#.*\n)*/.exec(text)![0]}${dump(file, { lineWidth: -1 })}`;
}
