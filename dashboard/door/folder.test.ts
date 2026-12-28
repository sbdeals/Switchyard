// The program that works on the owner's folders, with real files.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PROGRAM = readFileSync(path.join(__dirname, "folder.mjs"), "utf8");
let root: string;

function ask(question: object, content: Buffer | string = "", before = ""): { answer: Record<string, any>; body: Buffer } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const input = Buffer.concat([Buffer.from(`${JSON.stringify(question)}\n`), Buffer.from(content)]);
  const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", before + PROGRAM], { input, env: { ...process.env, FOLDERS: root }, maxBuffer: 64e6 });
  const end = stdout.indexOf(10);
  if (end < 0) throw new Error(stderr.toString());
  return { answer: JSON.parse(stdout.subarray(0, end).toString()), body: stdout.subarray(end + 1) };
}
const put = (file: string, text: string, days = 0) => {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  const at = Date.now() / 1000 - days * 86_400;
  utimesSync(full, at, at);
};

beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "folders-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("looking", () => {
  it("lists folders first and leaves out hidden ones", () => {
    put("Documents/b.txt", "hello");
    put("Documents/a/inside.txt", "x");
    put("Documents/.secret", "x");
    const { answer } = ask({ do: "list", path: "Documents" });
    expect(answer.entries.map((one: { name: string; folder: boolean }) => [one.name, one.folder])).toEqual([["a", true], ["b.txt", false]]);
    expect(answer.total).toBe(2);
    expect(answer.entries[1].size).toBe(5);
    expect(answer.hidden).toBe(1);
  });

  it("says what is wrong in words that can be passed on", () => {
    expect(ask({ do: "list", path: "Documents/none" }).answer).toEqual({ problem: "There is nothing called none in Documents." });
    put("Documents/b.txt", "hello");
    expect(ask({ do: "list", path: "Documents/b.txt" }).answer.problem).toMatch(/is a file/);
    expect(ask({ do: "read", path: "Documents", most: 10 }).answer.problem).toMatch(/is a folder/);
  });

  it("never leaves the folders, neither by dots nor by links", () => {
    put("Documents/b.txt", "hello");
    symlinkSync("/etc", path.join(root, "Documents/etc"));
    expect(ask({ do: "read", path: "Documents/../../etc/passwd", most: 1000 }).answer.problem).toMatch(/outside/);
    expect(ask({ do: "read", path: "Documents/etc/passwd", most: 1000 }).answer.problem).toMatch(/outside/);
    expect(ask({ do: "list", path: "Documents/etc" }).answer.problem).toMatch(/outside/);
    expect(ask({ do: "write", path: "Documents/etc/new.txt" }, "x").answer.problem).toMatch(/outside/);
  });

  it("gives the bytes of a file exactly, and refuses one that is too big", () => {
    const bytes = Buffer.from([0, 10, 13, 255, 254, 10, 0]);
    mkdirSync(path.join(root, "Pictures"));
    writeFileSync(path.join(root, "Pictures/a.bin"), bytes);
    const { answer, body } = ask({ do: "read", path: "Pictures/a.bin", most: 100 });
    expect(answer.size).toBe(7);
    expect(body.equals(bytes)).toBe(true);
    expect(ask({ do: "read", path: "Pictures/a.bin", most: 3 }).answer.problem).toMatch(/too big/);
  });

  it("packs a folder with everything in it, except its trash", () => {
    put("Documents/2026/a.txt", "a");
    put("Documents/2026/.switchyard-trash/x/b.txt", "b");
    put("Documents/2026/-n.txt", "n");
    put("Documents/-old/c.txt", "c");
    const packed = (folder: string) => {
      const { answer, body } = ask({ do: "pack", path: folder });
      return { ...answer, files: spawnSync("tar", ["-t"], { input: body }).stdout.toString().trim().split("\n").sort() };
    };
    expect(packed("Documents/2026")).toEqual({ name: "2026", files: ["2026/", "2026/-n.txt", "2026/a.txt"] });
    expect(packed("Documents/-old")).toEqual({ name: "-old", files: ["-old/", "-old/c.txt"] });
  });

  it("finds the folders that people have", () => {
    for (const folder of ["home/sam/Documents", "home/sam/.ssh", "home/sam/Pictures", "etc/ssl", "mnt/nas"]) mkdirSync(path.join(root, folder), { recursive: true });
    expect(ask({ do: "suggest" }).answer.folders.sort()).toEqual(["home/sam/Documents", "home/sam/Pictures", "mnt/nas"]);
  });

  it("says whom a folder belongs to", () => {
    put("Documents/a.txt", "a");
    expect(ask({ do: "about", path: "Documents" }).answer).toEqual({ folder: true, uid: process.getuid!(), gid: process.getgid!() });
    expect(ask({ do: "about", path: "Documents/a.txt" }).answer.folder).toBe(false);
  });
});

describe("Switchyard's backups, which hold all passwords", () => {
  const NAME = "Disk/Old [1]*";
  beforeEach(() => {
    put("Disk/Papers/a.txt", "the password is in the safe");
    put("Disk/Copies/.switchyard", "");
    put("Disk/Copies/2026-12-26T02-00-00Z/rebuild/config.json", '"password": "hunter2"');
    // One that somebody brought here, under a name of his own.
    for (const file of ["restore.sh", "parts.tsv", "secrets/password"]) put(`${NAME}/${file}`, "password hunter2");
    for (const file of ["restore.sh", "parts.tsv"]) put(`Disk/shop/node_modules/old/${file}`, "password hunter2");
    // Neither of these is one.
    put("Disk/Tools/restore.sh", "password forgotten?");
    put("Disk/shop/.switchyard/link.json", "{}");
    put("Disk/shop/index.html", "x");
  });

  it("stay closed wherever they lie, by what is in them", () => {
    symlinkSync("Old [1]*/secrets", path.join(root, "Disk/link"));
    for (const question of [
      ...["Disk/Copies/2026-12-26T02-00-00Z/rebuild/config.json", `${NAME}/secrets/password`, "Disk/link/password"].map((at) => ({ do: "read", path: at, most: 100 })),
      { do: "about", path: NAME }, { do: "about", path: "Disk/Copies" }, { do: "list", path: "Disk/Copies" }, { do: "find", in: [NAME], words: "hunter2" }, { do: "pack", path: NAME },
      { do: "state", paths: [NAME] }, { do: "write", path: `${NAME}/new.txt` }, { do: "tidy", move: {}, trash: [`${NAME}/parts.tsv`] },
    ]) expect(ask(question, "x").answer.problem, JSON.stringify(question)).toMatch(/^Switchyard's backups are in Disk\/(Copies|Old \[1\]\*), with all passwords in them, so it stays closed\.$/);
  });

  it("aren't in any list, find or archive of a folder around them", () => {
    const { answer } = ask({ do: "list", path: "Disk" });
    expect([answer.entries.map(({ name }: { name: string }) => name), answer.total, answer.hidden]).toEqual([["Papers", "shop", "Tools"], 3, 2]);
    expect(ask({ do: "find", in: ["Disk"], words: "password" }).answer.hits.map((hit: { path: string }) => hit.path).sort()).toEqual(["Disk/Papers/a.txt", "Disk/Tools/restore.sh"]);
    expect(ask({ do: "state", paths: ["Disk"] }).answer.states[0]).toMatchObject({ files: 3, hidden: 3 });
    const files = spawnSync("tar", ["-t"], { input: ask({ do: "pack", path: "Disk" }).body }).stdout.toString().trim().split("\n").filter((file) => !file.endsWith("/")).sort();
    expect(files).toEqual(["Disk/Papers/a.txt", "Disk/Tools/restore.sh", "Disk/shop/index.html"]);
  });

  it("aren't offered", () => {
    for (const file of ["mnt/usb/.switchyard", "mnt/nas/a.txt", "home/sam/Copy/parts.tsv", "home/sam/Copy/restore.sh"]) put(file, "x");
    expect(ask({ do: "suggest" }).answer.folders).toEqual(["mnt/nas"]);
  });
});

describe("hidden files", () => {
  const all = () => (readdirSync(root, { recursive: true }) as string[]).sort();

  beforeEach(() => {
    put("Documents/shop/a.txt", "a");
    put("Documents/shop/.env", "PASSWORD=hunter2");
    put("Documents/shop/.git/config", "x");
    put("Documents/.ssh/id_rsa", "key");
  });

  it("stay closed, however somebody asks for them", () => {
    symlinkSync(".ssh", path.join(root, "Documents/keys"));
    symlinkSync("shop/.env", path.join(root, "Documents/settings.txt"));
    const before = all();
    for (const question of [
      ...["Documents/shop/.env", "Documents/shop/.none", "Documents/.ssh/id_rsa", "Documents/keys/id_rsa", "Documents/settings.txt", "Documents/shop/../.ssh/id_rsa"].map((at) => ({ do: "read", path: at, most: 100 })),
      ...["Documents/.ssh", "Documents/keys"].flatMap((at) => [{ do: "list", path: at }, { do: "find", in: [at], words: "key" }, { do: "pack", path: at }, { do: "state", paths: [at] }]),
      ...["Documents/.bashrc", "Documents/.config/a.txt", "Documents/keys/new"].map((at) => ({ do: "write", path: at })),
      ...[{ "Documents/shop/.env": "Documents/env.txt" }, { "Documents/shop/a.txt": "Documents/shop/.a" }].map((move) => ({ do: "tidy", move, trash: [] })),
      { do: "tidy", move: {}, trash: ["Documents/.ssh"] },
    ]) expect(ask(question, "x").answer.problem, JSON.stringify(question)).toMatch(/is hidden .*so it stays closed\.$/);
    expect(all()).toEqual(before);
  });

  /** A disk that finds `is` also when it is asked for `asked`, and only in its lists tells what it is called. */
  const disk = (asked: string, is: string) => `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    for (const name of ["lstatSync", "statSync", "readFileSync", "realpathSync"]) {
      const real = fs[name];
      fs[name] = (at, ...more) => { const got = real(String(at).replace("${asked}", "${is}"), ...more); return name === "realpathSync" && String(at).includes("${asked}") ? at : got; };
    }
    syncBuiltinESMExports();\n`;

  it("stay closed under their other name on a Windows disk, which no list shows", () => {
    const windows = disk("ENV~1", ".env");
    put("Documents/shop/LETTER~1.TXT", "a real name");
    expect(ask({ do: "read", path: "Documents/shop/ENV~1", most: 100 }, "", windows).answer).toEqual({ problem: "There is nothing called ENV~1 in Documents/shop." });
    expect(ask({ do: "write", path: "Documents/shop/ENV~1", replaces: "x" }, "x", windows).answer.problem).toMatch(/nothing called/);
    expect(ask({ do: "read", path: "Documents/shop/LETTER~1.TXT", most: 100 }, "", windows).body.toString()).toBe("a real name");
  });

  it("stay closed on an old Mac disk, which skips letters that nobody can see", () => {
    for (const unseen of ["\u200c", "\ufeff\u202e"]) {
      const mac = disk(`${unseen}.`, ".");
      for (const at of [`Documents/shop/${unseen}.env`, `Documents/${unseen}.ssh/id_rsa`]) expect(ask({ do: "read", path: at, most: 100 }, "", mac).answer.problem, JSON.stringify(at)).toMatch(/is hidden/);
      expect(ask({ do: "write", path: `Documents/${unseen}.bashrc` }, "x").answer.problem).toMatch(/is hidden/);
    }
  });

  it("don't come along in a copy, and are counted", () => {
    const { body } = ask({ do: "pack", path: "Documents/shop" });
    expect(spawnSync("tar", ["-t"], { input: body }).stdout.toString().trim().split("\n").sort()).toEqual(["shop/", "shop/a.txt"]);
    expect(ask({ do: "state", paths: ["Documents/shop"] }).answer.states[0]).toMatchObject({ files: 1, hidden: 2 });
  });

  it("can still be moved back from our own trash with the folder they are in", () => {
    const { trash } = ask({ do: "tidy", move: {}, trash: ["Documents/shop"] }).answer;
    expect(ask({ do: "list", path: trash[0] }).answer.entries).toMatchObject([{ name: "shop", folder: true }]);
    expect(ask({ do: "list", path: "Documents" }).answer).toMatchObject({ total: 0, hidden: 1 });
    expect(ask({ do: "read", path: `${trash[0]}/shop/.env`, most: 100 }).answer.problem).toMatch(/is hidden/);
    expect(ask({ do: "tidy", move: { [`${trash[0]}/shop`]: "Documents/shop" }, trash: [] }).answer.moved).toBe(1);
    expect(readFileSync(path.join(root, "Documents/shop/.env"), "utf8")).toBe("PASSWORD=hunter2");
  });
});

describe("finding", () => {
  it("finds by name and by what is written inside, whatever the accents", () => {
    put("Documents/2026/Rechnung Müller.txt", "Betrag 80 Euro", 3);
    put("Documents/notes.md", "The plumber came.\nInvoice from Muller, 80 euro", 1);
    put("Documents/other.txt", "nothing");
    put("Documents/node_modules/x/muller.txt", "x");
    const { answer } = ask({ do: "find", in: ["Documents"], words: "muller" });
    expect(answer.hits.map((hit: { path: string }) => hit.path)).toEqual(["Documents/2026/Rechnung Müller.txt", "Documents/notes.md"]);
    expect(answer.hits[1].line).toBe("Invoice from Muller, 80 euro");
    expect(answer.complete).toBe(true);
    expect(ask({ do: "find", in: ["Documents"], words: "euro invoice" }).answer.hits).toHaveLength(1);
  });

  it("names papers it can't look into, so that nobody believes they were read", () => {
    put("Documents/bill.pdf", "%PDF-1.7 binary\0stuff muller");
    const { answer } = ask({ do: "find", in: ["Documents"], words: "muller" });
    expect(answer.hits).toEqual([]);
    expect(answer.unread).toBe(1);
  });
});

describe("instruction files in shared folders", () => {
  it("refuses new instruction names before creating even a parent folder", () => {
    mkdirSync(path.join(root, "Documents"));
    for (const name of [
      "AGENTS.md", "claude.MD", "agents.override.md", "CLAUDE.local.md", "AG\u200dENTS.md", "ＣＬＡＵＤＥ．ｍｄ",
      "Agents.md. ", "CLAUDE.md::$DATA", "AGENTS.md/subfile",
    ]) {
      const question = { do: "write", path: "Documents/new/" + name };
      expect(ask(question, "new").answer.problem, name).toMatch(/instruction files.*read.only/i);
    }
    expect(readdirSync(path.join(root, "Documents"))).toEqual([]);
  });

  it("allows reading but refuses replacement even with the right mark", () => {
    const file = "Documents/repo/CLAUDE.md";
    put(file, "owner");
    const { answer, body } = ask({ do: "read", path: file, most: 100 });
    expect(body.toString()).toBe("owner");
    expect(ask({ do: "write", path: file, replaces: answer.mark }, "changed").answer.problem).toMatch(/instruction files/i);
    expect(readFileSync(path.join(root, file), "utf8")).toBe("owner");
    expect(existsSync(path.join(root, "Documents/.switchyard-trash"))).toBe(false);
  });

  it("protects the resolved path as well as the requested name", () => {
    const target = path.join(root, "Documents/AGENTS.md");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, path.join(root, "Documents/alias"), "junction");
    expect(ask({ do: "write", path: "Documents/alias/new.md" }, "draft").answer.problem).toMatch(/instruction files/i);
    expect(readdirSync(target)).toEqual([]);
  });

  it("doesn't overwrite instructions through an existing link at a temporary name", () => {
    put("Documents/AGENTS.md", "owner");
    const link = `import { linkSync } from "node:fs";
      const base = process.env.FOLDERS + "/Documents/";
      linkSync(base + "AGENTS.md", base + ".notes.md." + process.pid + ".new");\n`;
    expect(ask({ do: "write", path: "Documents/notes.md" }, "draft", link).answer.size).toBe(5);
    expect(readFileSync(path.join(root, "Documents/AGENTS.md"), "utf8")).toBe("owner");
  });

  it("checks both ends and whole folder trees before doing any part of a move or deletion", () => {
    const file = "Documents/repo/nested/AGENTS.md";
    put(file, "owner");
    put("Documents/new.txt", "draft");
    put("Documents/keep.txt", "keep");
    const first = { "Documents/keep.txt": "Documents/other.txt" };
    for (const question of [
      { move: { ...first, "Documents/new.txt": "Documents/claUde.md" }, trash: [] },
      { move: { ...first, [file]: "Documents/old.md" }, trash: [] },
      { move: { ...first, "Documents/repo": "Documents/renamed" }, trash: [] },
      { move: first, trash: [file] },
      { move: first, trash: ["Documents/repo"] },
    ]) expect(ask({ do: "tidy", ...question }).answer.problem).toMatch(/instruction files/i);
    expect(readFileSync(path.join(root, file), "utf8")).toBe("owner");
    expect(readdirSync(path.join(root, "Documents")).sort()).toEqual(["keep.txt", "new.txt", "repo"]);
  });

  it("also checks names inside folders omitted from listings and search", () => {
    put("Documents/Project/.hidden/CLAUDE.md", "owner");
    expect(ask({ do: "tidy", move: {}, trash: ["Documents/Project"] }).answer.problem).toMatch(/instruction files/i);
    expect(readFileSync(path.join(root, "Documents/Project/.hidden/CLAUDE.md"), "utf8")).toBe("owner");
  });

  it("still saves and moves ordinary Markdown files beside instructions", () => {
    put("Documents/repo/AGENTS.md", "owner");
    expect(ask({ do: "write", path: "Documents/repo/docs/AGENTS.md.example" }, "draft").answer.size).toBe(5);
    const move = { "Documents/repo/docs": "Documents/repo/manual" };
    expect(ask({ do: "tidy", move, trash: [] }).answer.moved).toBe(1);
    expect(readFileSync(path.join(root, "Documents/repo/manual/AGENTS.md.example"), "utf8")).toBe("draft");
  });
});

describe("changing", () => {
  it("writes a new file with its folders", () => {
    mkdirSync(path.join(root, "Documents"));
    const { answer } = ask({ do: "write", path: "Documents/new/list.txt" }, "milk\n");
    expect(answer).toMatchObject({ size: 5, old: null });
    expect(readFileSync(path.join(root, "Documents/new/list.txt"), "utf8")).toBe("milk\n");
    expect(readdirSync(path.join(root, "Documents/new"))).toEqual(["list.txt"]);
  });

  it("keeps the old version, and only replaces what the owner agreed to", () => {
    put("Documents/list.txt", "old text");
    chmodSync(path.join(root, "Documents/list.txt"), 0o640);
    expect(ask({ do: "write", path: "Documents/list.txt" }, "new").answer.problem).toMatch(/already/);
    const [state] = ask({ do: "state", paths: ["Documents/list.txt"] }).answer.states;
    expect(ask({ do: "write", path: "Documents/list.txt", replaces: "something else" }, "new").answer.problem).toMatch(/changed/);
    const { answer } = ask({ do: "write", path: "Documents/list.txt", replaces: state.mark }, "new");
    expect(readFileSync(path.join(root, "Documents/list.txt"), "utf8")).toBe("new");
    expect(statSync(path.join(root, "Documents/list.txt")).mode & 0o777).toBe(0o640);
    expect(answer.old).toMatch(/^Documents\/\.switchyard-trash\/.+\/list\.txt$/);
    expect(readFileSync(path.join(root, answer.old), "utf8")).toBe("old text");
  });

  it("names what it keeps after the owner's clock", () => {
    put("Documents/a.txt", "a");
    const there = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" });
    const { trash } = ask({ do: "tidy", move: {}, trash: ["Documents/a.txt"], zone: "Asia/Tokyo" }).answer;
    expect(trash[0].split("/").at(-1).slice(0, 13)).toBe(there.slice(0, 13));
    expect(trash[0]).toMatch(/^Documents\/\.switchyard-trash\/\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d$/);
  });

  it("moves and throws away all or nothing", () => {
    put("Downloads/a.pdf", "a");
    put("Downloads/b.pdf", "b");
    put("Downloads/bills/b.pdf", "older b");
    const move = { "Downloads/a.pdf": "Downloads/bills/a.pdf", "Downloads/b.pdf": "Downloads/bills/b.pdf" };
    expect(ask({ do: "tidy", move, trash: [] }).answer.problem).toMatch(/already.*b\.pdf/);
    expect(existsSync(path.join(root, "Downloads/a.pdf"))).toBe(true);
    const { answer } = ask({ do: "tidy", move: { "Downloads/a.pdf": "Downloads/bills/a.pdf" }, trash: ["Downloads/b.pdf"] });
    expect(answer).toMatchObject({ moved: 1, trashed: 1 });
    expect(existsSync(path.join(root, "Downloads/bills/a.pdf"))).toBe(true);
    expect(existsSync(path.join(root, "Downloads/b.pdf"))).toBe(false);
    expect(readFileSync(path.join(root, answer.trash[0], "b.pdf"), "utf8")).toBe("b");
  });

  it("takes everything back if one step doesn't work", () => {
    put("Downloads/a.txt", "a");
    put("Downloads/x/keep.txt", "k");
    // The second one would move a folder into itself.
    const { answer } = ask({ do: "tidy", move: { "Downloads/a.txt": "Downloads/y/a.txt", "Downloads/x": "Downloads/x/inner" }, trash: [] });
    expect(answer.problem).toBeTruthy();
    expect(readFileSync(path.join(root, "Downloads/a.txt"), "utf8")).toBe("a");
    expect(readFileSync(path.join(root, "Downloads/x/keep.txt"), "utf8")).toBe("k");
  });

  it("refuses to throw away a whole opened folder", () => {
    put("Downloads/a.txt", "a");
    expect(ask({ do: "tidy", move: {}, trash: ["Downloads"] }).answer.problem).toMatch(/whole folder/);
    expect(ask({ do: "tidy", move: { Downloads: "Downloads/b" }, trash: [] }).answer.problem).toMatch(/whole folder/);
  });

  it("empties its trash after thirty days", () => {
    put("Downloads/.switchyard-trash/2026-01-01 10.00.00/old.txt", "old");
    put("Downloads/a.txt", "a");
    ask({ do: "tidy", move: {}, trash: ["Downloads/a.txt"] });
    const left = readdirSync(path.join(root, "Downloads/.switchyard-trash"));
    expect(left).toHaveLength(1);
    expect(left[0]).not.toMatch(/^2026-01-01/);
  });

  it("keeps everything for thirty whole days, also where the clock is far behind", () => {
    const early = new Date(Date.now() - 29.7 * 86_400_000).toLocaleString("sv-SE", { timeZone: "Pacific/Honolulu" }).replaceAll(":", ".");
    put(`Downloads/.switchyard-trash/${early}/old.txt`, "old");
    put("Downloads/a.txt", "a");
    ask({ do: "tidy", move: {}, trash: ["Downloads/a.txt"], zone: "Pacific/Honolulu" });
    expect(readdirSync(path.join(root, "Downloads/.switchyard-trash"))).toContain(early);
  });

  it("counts what is in a folder for the question to the owner", () => {
    put("Downloads/x/1.txt", "12345");
    put("Downloads/x/y/2.txt", "123");
    const { states } = ask({ do: "state", paths: ["Downloads/x", "Downloads/none"] }).answer;
    expect(states[0]).toMatchObject({ kind: "folder", files: 2, size: 8 });
    expect(states[1]).toMatchObject({ kind: null });
  });
});
