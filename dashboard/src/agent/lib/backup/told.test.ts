import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { listen } from "./told";

const hear = (...lines: string[]) => {
  const ear = listen();
  for (const line of lines) ear.line(line.replaceAll(" | ", "\t"));
  return ear.heard;
};

describe("what the backup program says", () => {
  it("a copy that was made, tested and listed", () => {
    const heard = hear(
      "started | 2026-12-26T03-00-00Z | night", "room | 1000 | 9000 | 500", "at | 400", "doing | database | shop-db | shop-db", "made | 2026-12-26T03-00-00Z | 812 | 0",
      "tested | ok | 2 | 83 | 1 |  | ",
      "copy | 2026-12-26T03-00-00Z | night | 1798254000 | 1798254060 | 812 | ", "part | database | shop-db | shop-db | 512 | postgres", "part | volume | shop,shop-admin | shop-data | 300 | 420",
      "app | shop-db | postgres | id-1 | Shop database | Home", "test | ok | 1798254100 | 2 | 83 | 1 |  | ",
      "copy | 2026-12-25T10-00-00Z | before | 1798192800 | 1798192810 | 5 | shop shop-db",
      "folder | 9000 | 20000 | other",
    );
    expect(heard).toMatchObject({ copy: { id: "2026-12-26T03-00-00Z", reason: "night" }, need: 1000, bytes: 400, done: 1, tests: 0, made: { bytes: 812, missing: 0 }, tested: { state: "ok", servers: 2, tables: 83, files: 1 }, failed: null });
    expect(heard.copies).toEqual([
      {
        id: "2026-12-26T03-00-00Z", reason: "night", startedAt: 1798254000_000, finishedAt: 1798254060_000, bytes: 812, only: [],
        parts: [{ kind: "database", owner: "shop-db", name: "shop-db", bytes: 512, info: "postgres" }, { kind: "volume", owner: "shop,shop-admin", name: "shop-data", bytes: 300, info: "420" }],
        apps: [{ app: "shop-db", kind: "postgres", id: "id-1", name: "Shop database", project: "Home" }],
        test: { state: "ok", at: 1798254100_000, servers: 2, tables: 83, files: 1, what: "", why: "" },
      },
      { id: "2026-12-25T10-00-00Z", reason: "before", startedAt: 1798192800_000, finishedAt: 1798192810_000, bytes: 5, only: ["shop", "shop-db"], parts: [], apps: [], test: null },
    ]);
    expect(heard.folder).toEqual({ free: 9000, size: 20000, disk: "other" });
  });

  it("what went wrong, and what was put back", () => {
    expect(hear("failed | room | 12000 | 8000 | 5000").failed).toEqual({ what: "room", about: ["12000", "8000", "5000"] });
    expect(hear("problem | volume | shop | shop-data | It was started again and again.").problems).toEqual([{ kind: "volume", owner: "shop", name: "shop-data", why: "It was started again and again." }]);
    expect(hear("from | 2026-12-26T03-00-00Z | shop | shop-db", "testing | files |  | ", "changed", "back | shop | shop-db")).toMatchObject({ from: { copy: "2026-12-26T03-00-00Z", apps: ["shop", "shop-db"] }, tests: 1, changed: true, back: ["shop", "shop-db"] });
    expect(hear("from | 2026-12-26T03-00-00Z").from).toEqual({ copy: "2026-12-26T03-00-00Z", apps: [] });
    expect(hear("newer | blog-x1 | Blog", "back").back).toEqual([]);
    expect(hear("newer | blog-x1 | Blog").newer).toEqual(["Blog"]);
  });

  it("what is left to do after a power cut, and everything anew when it goes on", () => {
    const before = ["from | 2026-12-26T03-00-00Z", "testing | files |  | ", "changed", "newer | blog-x1 | Blog", "doing | app | shop | Shop", "problem | app | shop | Shop | no", "failed | half | no"];
    const cut = "unfinished | 2026-12-26T03-00-00Z | 2026-12-26T09-00-00Z | 1798254000 | files,app:shop-db";
    expect(hear(...before, `${cut} | half | no`).unfinished).toEqual({ copy: "2026-12-26T03-00-00Z", before: "2026-12-26T09-00-00Z", since: 1798254000_000, done: ["files", "app:shop-db"], failed: { what: "half", about: ["no"] } });
    const again = hear(...before, cut, "copy | 2026-12-25T10-00-00Z | night | 1798192800 | 1798192810 | 5 | ", "from | 2026-12-26T03-00-00Z", "doing | app | shop | Shop");
    expect(again).toMatchObject({ changed: true, unfinished: null, failed: null, problems: [], newer: [], back: null, done: 1, tests: 0, copies: [] });
    expect(hear("unfinished | 2026-12-26T03-00-00Z |  | 1798254000 | files").unfinished).toMatchObject({ before: "", done: ["files"], failed: null });
  });

  it("nothing it doesn't know, and no list of copies unless there was one", () => {
    const heard = hear("Error response from daemon: hello", "", "constructor | x", "at | twelve");
    expect(heard).toMatchObject({ copy: null, made: null, failed: null, back: null, bytes: 0 });
    expect(heard.folder).toBeNull();
  });
});
