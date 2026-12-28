import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { closeDb } from "../core/db";
import { changeSettings } from "../core/settings";
import type { OpenFolder } from "../core/types";
import { cleanPath, dockerPath, folderProblem, nameFor, placeIn } from "./folder-paths";

afterEach(closeDb);

const open = (path: string, name = path.split(/[\\/]/).at(-1)!): OpenFolder => ({ name, path, write: false, uid: 1000, gid: 1000 });

describe("which folders may be opened", () => {
  it.each([
    "/home/sam/Documents", "/home/sam/Documents/2026", "/Users/sam/Pictures", "/root/papers", "/mnt/nas/films", "/media/sam/USB", "/srv", "/data", "/volume1/photo", "/mnt/user/media",
    "C:\\Users\\Sam\\Documents", "D:\\Films", "/mnt/c/Users/Sam/Documents", "/opt/media", "/home/sam/notes~1", "/home/sam/نامه\u200cها",
  ])("opens %s", (path) => { expect(folderProblem(cleanPath(path))).toBeNull(); });

  it.each([
    ["/", /whole disk/], ["C:\\", /whole disk/], ["/mnt/c", /whole disk/],
    ["/etc", /system/], ["/etc/dokploy", /system/], ["/var/lib/docker/volumes", /system/], ["/var/run", /system/], ["/proc/1/root", /system/], ["C:\\Windows\\System32", /system/], ["/mnt/c/Windows", /system/], ["/Library", /system/],
    ["/home", /passwords/], ["/home/sam", /passwords/], ["/home/sam/", /passwords/], ["/Users/sam", /passwords/], ["C:/Users/Sam", /passwords/], ["/root", /passwords/], ["/mnt/c/Users/Sam", /passwords/],
    ["/Users/sam/Library/Keychains", /passwords/], ["C:\\Users\\Sam\\AppData\\Roaming", /passwords/],
    ["/home/sam/.ssh", /Hidden/], ["/home/sam/Documents/.git", /Hidden/],
    ["/home/sam/Documents/../../../etc", /system/], ["/home/sam/Documents/../.ssh", /Hidden/], ["C:\\Users\\Sam\\Documents\\..\\AppData", /whole path/],
    ["C:\\Users\\Sam\\SSH~1", /short name/], ["/mnt/d/PROGRA~1", /short name/],
    ["/Users/sam/\u200c.ssh", /Hidden/], ["/Users/sam/Lib\u200drary/Keychains", /passwords/],
    ["Documents", /whole path/], ["~/Documents", /whole path/], ["", /whole path/], ["/mnt", /Choose/], ["/media", /Choose/],
  ] as const)("keeps %s closed", (path, why) => { expect(folderProblem(cleanPath(path))).toMatch(why); });
});

describe("the backups, which hold all passwords", () => {
  it.each([
    ["/mnt/usb/Copies", ["/mnt/usb/Copies", "/mnt/usb", "/mnt/usb/Copies/2026", "/mnt/USB/copies", "/mnt/usb/Cop\u200cies"], ["/mnt/usb/Papers", "/mnt/usb/Copies2", "/mnt/usb2"]],
    ["D:\\Copies\\Home", ["D:\\Copies", "d:/copies/home", "D:\\Copies\\Home\\2026"], ["D:\\Papers", "E:\\Copies\\Home"]],
  ])("in %s are never opened, nor a folder around them or in them", (folder, closed, others) => {
    changeSettings("backup", { folder });
    for (const one of closed) expect(folderProblem(cleanPath(one)), one).toBe(`Your backups are in ${folder}, with all of your passwords in them, so this folder stays closed. Choose another one.`);
    for (const one of others) expect(folderProblem(cleanPath(one)), one).toBeNull();
  });

  it("stay closed where they were before, too", () => {
    expect(folderProblem("/mnt/old/2026-12-26T02-00-00Z/rebuild")).toMatch(/passwords/);
    expect(folderProblem("/home/sam/2026-12-26")).toBeNull();
  });
});

it("reads paths the way people write them", () => {
  expect(cleanPath(' "/home//sam/Documents/" ')).toBe("/home/sam/Documents");
  expect(cleanPath("c:/Users/Sam/My Papers/")).toBe("C:\\Users\\Sam\\My Papers");
  expect(dockerPath("C:\\Users\\Sam\\My Papers")).toBe("/run/desktop/mnt/host/c/Users/Sam/My Papers");
  expect(dockerPath("/Users/sam/Documents")).toBe("/Users/sam/Documents");
});

it("gives every folder a name of its own", () => {
  expect(nameFor("/home/sam/Documents", [])).toBe("Documents");
  expect(nameFor("/home/kim/documents", ["Documents"])).toBe("documents 2");
  expect(nameFor("D:\\Films", ["Documents"])).toBe("Films");
});

describe("what a path in a conversation means", () => {
  const folders = [open("/home/sam/Documents"), open("/home/sam/Documents/Bills", "Bills"), open("C:\\Users\\Sam\\Pictures")];
  const at = (words: string, list = folders) => placeIn(words, list)?.path ?? null;

  it("knows a folder by its name and by its place", () => {
    expect(at("Documents/2026/a.pdf")).toBe("Documents/2026/a.pdf");
    expect(at("documents/2026")).toBe("Documents/2026");
    expect(at("/home/sam/Documents/2026")).toBe("Documents/2026");
    expect(at("/home/sam/Documents/Bills/a.pdf")).toBe("Bills/a.pdf");
    expect(at("c:/Users/Sam/Pictures/a.jpg")).toBe("Pictures/a.jpg");
    expect(at("/folders/Documents/x")).toBe("Documents/x");
    expect(at("Documents")).toBe("Documents");
  });

  it("doesn't guess", () => {
    expect(at("2026/a.pdf")).toBeNull();
    expect(at("/home/sam/Documents2/a")).toBeNull();
    expect(at("/etc/passwd")).toBeNull();
    expect(at("2026/a.pdf", [open("/home/sam/Documents")])).toBe("Documents/2026/a.pdf");
    expect(at("/etc/passwd", [open("/home/sam/Documents")])).toBeNull();
  });
});
