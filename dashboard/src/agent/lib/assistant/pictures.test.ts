import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../core/owner", () => ({}));
const box = vi.hoisted(() => ({ ran: [] as { command: string[]; input: string }[], broken: "" }));
vi.mock("../containers", () => ({
  runInBox: async (_: string, command: string[], { input }: { input: Buffer }) => {
    box.ran.push({ command, input: input.toString() });
    return input.toString() === box.broken ? { code: 1, bytes: Buffer.alloc(0), err: "cannot identify image file" } : { code: 0, bytes: Buffer.from(`small ${input}`), err: "" };
  },
}));

import { addFile } from "./added";
import { isPicture } from "./added-line";
import { picturesOf } from "./pictures";

let data = "";
beforeEach(async () => { data = await mkdtemp(path.join(tmpdir(), "pictures-")); vi.stubEnv("SWITCHYARD_DATA_DIR", data); Object.assign(box, { ran: [], broken: "" }); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(data, { recursive: true, force: true }); });

const seen = (pictures: string[]) => pictures.map((picture) => Buffer.from(picture, "base64").toString());

it("knows a picture by its name", () => {
  expect(["a.jpg", "A.JPEG", "b.png", "c.webp", "from my phone.HEIC", "d.gif"].every(isPicture)).toBe(true);
  expect(["bill.pdf", "notes.txt", "jpg", "a.jpg.exe", "drawing.svg"].some(isPicture)).toBe(false);
});

it("makes the pictures of a message small, in the closed computer", async () => {
  for (const name of ["cake.jpg", "bill.pdf", "sign.PNG"]) await addFile(name, Buffer.from(name));
  expect(seen(await picturesOf(["cake.jpg", "bill.pdf", "sign.PNG"]))).toEqual(["small cake.jpg", "small sign.PNG"]);
  expect(box.ran.map(({ input }) => input)).toEqual(["cake.jpg", "sign.PNG"]);
  expect(box.ran[0].command.join(" ")).toContain("ulimit -v");
});

it("leaves out what can't be opened or isn't there, and what is too much for one message", async () => {
  box.broken = "broken";
  await addFile("broken.jpg", Buffer.from("broken"));
  for (let n = 1; n <= 12; n++) await addFile(`${n}.jpg`, Buffer.from(`${n}`));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(seen(await picturesOf(["gone.jpg", "broken.jpg", "1.jpg"]))).toEqual(["small 1"]);
  expect(await picturesOf(Array.from({ length: 12 }, (_, n) => `${n + 1}.jpg`))).toHaveLength(10);
});
