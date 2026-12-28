/** What the assistant can do in the folders the owner opened, and how it asks for a door. */
import "server-only";
import { createHash } from "node:crypto";
import { runInBox } from "../containers";
import { Refusal } from "../core/route";
import { getSettings } from "../core/settings";
import { quoted } from "../gateway/redact";
import { tool } from "../gateway/registry";
import type { Tool } from "../gateway/types";
import { activeBrain } from "../models/brain";
import { addedFile, notAdded } from "./added";
import { isPicture } from "./added-line";
import { changeAssistant } from "./change";
import { aboutPicture, partsOf, textOf } from "./documents";
import { cleanPath, folderProblem, placeIn } from "./folder-paths";
import { findFiles, lookInto, meant, openFolder, openFolders, packed, readBytes, stateOf, tidyUp, writeFile, type FileState } from "./folders";
import { ASSISTANT, ASSISTANT_USER } from "./home";

const MB = 1024 * 1024;
const MOST_READ = 40 * MB;
const MOST_COPY = 50 * MB;
const COPIES = "/opt/data/workspace/copies";
const KEPT = "What is replaced or thrown away stays in the folder's own trash for 30 days";

const dayOf = (at: number) => new Date(at).toLocaleDateString("en-CA", { timeZone: getSettings("assistant").timezone || undefined });
const many = (count: number, one: string, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;
const sizeOf = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : many(bytes, "byte"));
const hiddenOnes = (count: number) => many(count, "hidden file or folder", "hidden files or folders");
const nameOf = (path: string) => path.split("/").at(-1)!;

const FILE = "the open folder's name, then / and the file, with the folders between them";
const ADDED_OR_FILE = `The name of an added file, or ${FILE}`;

function writable(words: string): string {
  const { folder, path } = meant(words);
  if (!folder.write) throw new Refusal(`${folder.name} is only open for reading. If the owner wants you to change things in there, use ask_for_access with this folder and change: true.`);
  return path;
}

const lookInFolder = tool<{ folder?: string }>({
  name: "list_owner_files", title: "Look into an open folder", risk: "look", only: "assistant",
  description: "Lists what is in one of the owner's open folders. Leave the folder out to see which ones are open.",
  input: { type: "object", properties: { folder: { type: "string", description: "The open folder's name, then / and the folder inside it", maxLength: 1000 } } },
  doing: ({ folder }) => (folder ? `Looking into ${folder}` : "Looking which folders are open"),
  async run({ folder }) {
    if (!folder?.trim()) {
      const open = openFolders();
      if (!open.length) meant("");
      return { ok: true, summary: `Looked which folders are open: ${open.map(({ name }) => name).join(", ")}`, text: open.map(({ name, path, write }) => `${name} (${path} on the owner's computer): ${write ? "you may read and change files" : "only for reading"}`).join("\n") };
    }
    const { path, total, hidden, entries } = await lookInto(folder);
    const lines = entries.map((entry) => (entry.folder ? `${entry.name}/` : `${entry.name}, ${sizeOf(entry.size)}, ${dayOf(entry.at)}`));
    if (total > entries.length) lines.push(`… and ${total - entries.length} more. Use find_owner_files.`);
    const shown = total ? quoted(`the folder ${path}`, lines.join("\n")) : hidden ? `There is nothing to see in ${path}.` : `${path} is empty.`;
    return { ok: true, summary: `Looked into ${path}`, text: hidden ? `${shown}\n${hiddenOnes(hidden)} left out.` : shown };
  },
});

const findInFolders = tool<{ words: string; folder?: string }>({
  name: "find_owner_files", title: "Find files in the open folders", risk: "look", only: "assistant",
  description: "Finds the owner's files by their name or by the words in them. All words must match. Hidden files stay closed.",
  input: {
    type: "object", required: ["words"],
    properties: { words: { type: "string", description: "One or two words", maxLength: 200 }, folder: { type: "string", description: "Only in there. Leave it out for all open folders", maxLength: 1000 } },
  },
  doing: ({ words, folder }) => `Looking for “${words}”${folder ? ` in ${folder}` : ""}`,
  async run({ words, folder }, { signal }) {
    const { hits, total, unread, complete } = await findFiles(words, folder, signal);
    const lines = hits.map(({ path, size, at, line }) => `${path}, ${sizeOf(size)}, ${dayOf(at)}${line ? `\n    ${line}` : ""}`);
    const rest = [
      total > hits.length ? `${total - hits.length} more were found. Use more words.` : "",
      unread ? `${many(unread, "PDF, Word or Excel file")} could only be searched by name. Use read_owner_file to look into one.` : "",
      complete ? "" : "There are too many files to look at all of them. Say in which folder to look.",
    ].filter(Boolean);
    return {
      ok: true, summary: `Looked for “${words}”: ${total ? `${many(total, "file")} found` : "nothing found"}`,
      text: [total ? quoted("the names and lines that were found", lines.join("\n")) : "Nothing was found.", ...rest].join("\n"),
    };
  },
});

/** What was added under this name. A name alone that can't be meant in an open folder was added, too, but longer ago. */
async function whatWasAdded(file: string) {
  const added = await addedFile(file);
  if (!added && !/[\\/]/.test(file) && !placeIn(file, openFolders())) throw notAdded(file);
  return added;
}

/** Reading on must not take a long paper apart again. */
const read = new Map<string, string[]>();

const readFile = tool<{ file: string; part?: number }>({
  name: "read_owner_file", title: "Read a file in an open folder", risk: "look", only: "assistant",
  description: "Reads a text, PDF, Word or Excel file that the owner added to the conversation, or one from their open folders. A long one comes in parts.",
  input: { type: "object", required: ["file"], properties: { file: { type: "string", description: ADDED_OR_FILE, maxLength: 1000 }, part: { type: "integer", description: "1 is the beginning" } } },
  doing: ({ file }) => `Reading ${nameOf(file)}`,
  async run({ file, part = 1 }, { signal }) {
    const added = await whatWasAdded(file);
    const { path, size, at, mark, bytes } = added ?? await readBytes(file, MOST_READ, signal);
    if (isPicture(path)) throw new Refusal(await aboutPicture(nameOf(path), added !== null));
    const key = `${path} ${mark}`;
    const parts = read.get(key) ?? partsOf(await textOf(nameOf(path), bytes, signal));
    read.delete(key);
    read.set(key, parts);
    if (read.size > 5) read.delete(read.keys().next().value!);
    const text = parts[part - 1];
    if (text === undefined) throw new Refusal(`${path} has only ${many(parts.length, "part")}.`);
    return {
      ok: true, summary: `Read ${path}${parts.length > 1 ? `, part ${part} of ${parts.length}` : ""}`,
      text: `${path}, ${sizeOf(size)}, changed ${dayOf(at)}${parts.length > 1 ? `, part ${part} of ${parts.length}` : ""}\n${quoted(`the file ${path}`, text)}${part < parts.length ? `\nRead part ${part + 1} to go on.` : ""}`,
    };
  },
});

const takeCopy = tool<{ file: string }>({
  name: "copy_owner_file", title: "Take a copy into its own computer", risk: "look", only: "assistant", advanced: true,
  description: "Copies a file that the owner added, or a file or folder from their open folders, into your own computer, where you can work on it. The original isn't touched.",
  input: { type: "object", required: ["file"], properties: { file: { type: "string", description: ADDED_OR_FILE, maxLength: 1000 } } },
  doing: ({ file }) => `Taking a copy of ${nameOf(file)}`,
  async run({ file }, { signal }) {
    const added = await whatWasAdded(file);
    if (added) {
      const { code, err } = await runInBox(ASSISTANT, ["sh", "-c", 'umask 002; mkdir -p "$1" && exec cat > "$1/$2"', "sh", COPIES, added.name], { user: String(ASSISTANT_USER), input: added.bytes, signal });
      if (code !== 0) throw new Error(`The copy couldn't be written: ${err.slice(0, 200)}`);
      return { ok: true, summary: `Took a copy of ${added.name}`, text: `DONE. The copy is ${COPIES}/${added.name} in your own computer.` };
    }
    const [state] = await stateOf([file]);
    if (!state.kind) throw new Refusal(`There is no ${state.path}.`);
    if (state.size > MOST_COPY) throw new Refusal(`${state.path} is too big for a copy (${sizeOf(state.size)}, at most ${sizeOf(MOST_COPY)}).`);
    const { name, archive } = await packed(file, MOST_COPY * 2, signal);
    const { code, err } = await runInBox(ASSISTANT, ["sh", "-c", 'umask 002; mkdir -p "$1" && exec tar -x --no-same-owner --no-same-permissions -C "$1"', "sh", COPIES], { user: String(ASSISTANT_USER), input: archive, signal });
    if (code !== 0) throw new Error(`The copy couldn't be unpacked: ${err.slice(0, 200)}`);
    return { ok: true, summary: `Took a copy of ${state.path}`, text: `DONE. The copy is ${COPIES}/${name} in your own computer.${state.hidden ? ` ${hiddenOnes(state.hidden)} left out.` : ""}` };
  },
});

interface Save { file: string; text?: string; copy_of?: string }

async function contentOf({ text, copy_of: copyOf }: Save): Promise<Buffer> {
  if ((text === undefined) === (copyOf === undefined)) throw new Refusal("Give either text or copy_of.");
  if (text !== undefined) return Buffer.from(text);
  const { code, bytes } = await runInBox(ASSISTANT, ["head", "-c", String(MOST_COPY + 1), "--", copyOf!], { user: String(ASSISTANT_USER), most: MOST_COPY + 1 });
  if (code !== 0) throw new Refusal(`There is no file ${copyOf} in your own computer. Give the full path.`);
  if (bytes.length > MOST_COPY) throw new Refusal(`${copyOf} is too big (at most ${sizeOf(MOST_COPY)}).`);
  return bytes;
}

async function prepareSave(input: Save) {
  const path = writable(input.file);
  const [there] = await stateOf([path], "write");
  if (there.kind === "folder") throw new Refusal(`${path} is a folder. Add a name for the file.`);
  return { path, there, content: await contentOf(input) };
}

const saveFile = tool<Save>({
  name: "save_owner_file", title: "Save a file in an open folder", risk: "danger", only: "assistant", advanced: true,
  description: "Writes text or a file from your own computer into an open folder. An older version is kept. Coding instruction files such as AGENTS.md and CLAUDE.md are read-only.",
  input: {
    type: "object", required: ["file"],
    properties: {
      file: { type: "string", description: `Where: ${FILE}`, maxLength: 1000 },
      text: { type: "string", description: "The whole new text", maxLength: 400_000 },
      copy_of: { type: "string", description: "Instead of text: the full path of a file in your own computer", maxLength: 1000 },
    },
  },
  doing: ({ file }) => `Saving ${nameOf(file)}`,
  async plan(input) {
    const { path, content, there } = await prepareSave(input);
    const beginning = input.text?.split("\n").slice(0, 12).map((line) => `│ ${line.slice(0, 160)}`) ?? [];
    const stamp = JSON.stringify([path, there.mark, createHash("sha256").update(content).digest("hex")]);
    if (!there.kind) return { title: `Save ${path}`, risk: "change", verb: "Save it", lines: [`A new file, ${sizeOf(content.length)}`, ...beginning], stamp };
    return {
      title: `Replace ${path}`, risk: "danger", verb: "Replace it", why: `${KEPT}.`, stamp,
      lines: [`Now: ${sizeOf(there.size)}, changed ${dayOf(there.at)}`, `Then: ${sizeOf(content.length)}`, ...beginning],
    };
  },
  async run(input) {
    const { path, content, there } = await prepareSave(input);
    const { old } = await writeFile(path, content, there.kind ? there.mark : undefined);
    return { ok: true, summary: old ? `Replaced ${path}` : `Saved ${path}`, text: `DONE. ${path} is saved.${old ? ` The old version is ${old}, for 30 days.` : ""}` };
  },
});

interface Tidy { move?: Record<string, string>; trash?: string[] }

/** "Move it to Bills" means into Bills, if that is a folder. */
async function targetsOf({ move = {}, trash = [] }: Tidy): Promise<{ move: Record<string, string>; trash: string[]; states: FileState[] }> {
  if (!Object.keys(move).length && !trash.length) throw new Refusal("Say what to move or to throw away.");
  const from = Object.keys(move).map(writable);
  const to = Object.values(move).map((one, i) => writable(/[\\/]$/.test(one) ? `${one}${nameOf(from[i])}` : one));
  const thrown = trash.map(writable);
  const [sources, targets] = [await stateOf([...from, ...thrown], "move"), await stateOf(to, "write")];
  const missing = sources.find(({ kind }) => !kind);
  if (missing) throw new Refusal(`There is no ${missing.path}.`);
  return { move: Object.fromEntries(from.map((one, i) => [one, targets[i].kind === "folder" && to[i] !== one ? `${to[i]}/${nameOf(one)}` : to[i]])), trash: thrown, states: sources };
}

const tidyFiles = tool<Tidy>({
  name: "tidy_owner_files", title: "Move files or throw them away", risk: "danger", only: "assistant", advanced: true,
  description: "Moves or renames files and folders of the owner, or puts them into the trash. Group related changes into one call. Coding instruction files and folders containing them must stay in place.",
  input: {
    type: "object",
    properties: {
      move: { type: "object", additionalProperties: { type: "string" }, description: 'From where to where: {"Downloads/a.pdf": "Documents/Bills/a.pdf"}' },
      trash: { type: "array", items: { type: "string" }, description: "What to throw away" },
    },
  },
  doing: () => "Tidying up",
  async plan(input) {
    const { move, trash, states } = await targetsOf(input);
    const moves = Object.entries(move);
    const parts = [moves.length ? `move ${many(moves.length, "thing")}` : "", trash.length ? `throw away ${many(trash.length, "thing")}` : ""].filter(Boolean).join(" and ");
    const about = (path: string) => { const { kind, files, hidden, size } = states.find((one) => one.path === path)!; return kind === "folder" ? `a folder with ${many(files, "file")}${hidden ? ` and ${hiddenOnes(hidden)}` : ""}, ${sizeOf(size)}` : sizeOf(size); };
    return {
      title: `${parts[0].toUpperCase()}${parts.slice(1)} in ${[...new Set(states.map(({ path }) => path.split("/")[0]))].join(" and ")}`,
      risk: "danger", verb: trash.length ? "Do it" : "Move them", ...(trash.length ? { why: `${KEPT}.` } : {}),
      lines: [...trash.map((one) => `Throw away ${one} (${about(one)})`), ...moves.map(([from, to]) => `${from} → ${to}`)],
      stamp: JSON.stringify([move, trash, states.map(({ mark }) => mark)]),
    };
  },
  async run(input) {
    const { move, trash } = await targetsOf(input);
    const done = await tidyUp(move, trash);
    const words = [done.moved ? `Moved ${many(done.moved, "thing")}` : "", done.trashed ? `${done.moved ? "threw" : "Threw"} away ${many(done.trashed, "thing")}` : ""].filter(Boolean).join(" and ");
    return { ok: true, summary: words, text: `DONE. ${words}.${done.trash.length ? ` For 30 days it can be moved back from ${done.trash.join(" and ")}.` : ""}` };
  },
});

/** A website could talk it into sending something out. The owner should know that before both doors are open. */
const bothOpen = (folders: string[], internet: boolean): string[] =>
  internet && folders.length ? [`Careful: with the internet open as well, what it reads in ${folders.join(" and ")} could also get out`] : [];

const askForAccess = tool<{ to: "internet" | "folder"; folder?: string; change?: boolean }>({
  name: "ask_for_access", title: "Ask for a door to be opened", risk: "danger", only: "assistant",
  description: "Asks the owner to open the internet for your own computer, or one of their folders for you. Use it when you need it for what they asked, and say why before you call it.",
  input: {
    type: "object", required: ["to"],
    properties: {
      to: { type: "string", enum: ["internet", "folder"], description: "What you need" },
      folder: { type: "string", description: "The folder's full path on the owner's computer. Never guess it: ask them", maxLength: 1000 },
      change: { type: "boolean", description: "true if you also have to change files in there" },
    },
  },
  doing: ({ to, folder }) => (to === "internet" ? "Asking for the internet" : `Asking for ${folder ?? "a folder"}`),
  async plan({ to, folder, change = false }) {
    const { name, internet, care } = getSettings("assistant");
    if (to === "internet") {
      if (internet) throw new Refusal("The internet is already open for your computer.");
      return {
        title: `Open the internet for ${name}'s own computer`, risk: "danger", final: true, verb: "Open it", target: { kind: "computer", id: "internet", name: "The internet" },
        why: "Every site it asks for is listed under Computer, where you can also close this door again.",
        lines: ["It can look things up on websites", "It can fetch programs and files for its own computer", "Your home network stays closed to it", ...bothOpen(openFolders().map((one) => one.name), true)],
        stamp: JSON.stringify(openFolders().map((one) => one.path)),
      };
    }
    if (!folder) throw new Refusal("Which folder? Ask the owner for its full path.");
    const path = cleanPath(folder);
    const problem = folderProblem(path);
    if (problem) throw new Refusal(problem);
    const open = openFolders().find((one) => one.path === path);
    if (open && (open.write || !change)) throw new Refusal(`This folder is already open. Its name is ${open.name}.`);
    const brain = await activeBrain();
    return {
      title: `Let ${name} ${change ? "work in" : "read"} the folder ${path}`, risk: "danger", final: true, verb: "Open it", target: { kind: "computer", id: path, name: path },
      why: brain && !brain.local ? `${name} thinks with ${brain.label}, so what it reads in there is sent there.` : "Nothing in there leaves this computer.",
      lines: [
        "Read every file in this folder and in the folders in it, but no hidden ones",
        ...(!change ? ["It can't change anything in there"] : care === "final" ? ["Save, replace, move and throw away files without asking you, because you chose that in the settings", KEPT]
          : ["Save new files. Before it replaces, moves or throws away anything, it asks you"]),
        ...(change ? ["Coding instruction files such as AGENTS.md and CLAUDE.md stay read-only"] : []),
        ...bothOpen([path], internet),
      ],
      stamp: JSON.stringify([path, change, brain?.label, internet, care]),
    };
  },
  async run({ to, folder, change = false }) {
    if (to === "internet") {
      await changeAssistant({ internet: true });
      return { ok: true, summary: "Opened the internet for its own computer", text: "DONE. The internet is open for your own computer. Go on with what you wanted to do." };
    }
    const { name, path, write } = await openFolder(folder!, change);
    return { ok: true, summary: `Opened the folder ${path}`, text: `DONE. The folder is open for you as ${name}${write ? ", for reading and changing" : ", only for reading"}. Go on with what you wanted to do.` };
  },
});

export const folderTools: readonly Tool[] = [lookInFolder, findInFolders, readFile, takeCopy, saveFile, tidyFiles, askForAccess];
