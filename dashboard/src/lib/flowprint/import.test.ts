import { describe, expect, it } from "vitest";
import { mapCsv, MAX_FILE_BYTES, parseCsvFile, suggestMapping } from "./csv";
import { InputError, normalizeRows } from "./normalize";
import { MAX_EVENTS } from "./types";

const first = ["a", "Open", "2026-05-01"];
const second = ["a", "Closed", "2026-05-02"];
const header = "id,stage,date";

describe("Flowprint CSV", () => {
  it("maps quoted fields, BOM, CRLF and multiline records without retaining other fields or raw IDs", () => {
    const data = parseCsvFile(
      '\uFEFFid,"Order ID",Status,Occurred_at,Notes\r\n' +
      '1,"private, ""id""","Ready, ""approved""",2026-05-01,"private\r\nnote"\r\n' +
      '\r\n2,"private, ""id""",Shipped,2026-05-03,',
    );
    const mapping = suggestMapping(data.columns);
    expect(mapping).toEqual({ id: "Order ID", stage: "Status", at: "Occurred_at" });
    expect(data.rows[0][4]).toBe("private\r\nnote");
    expect(data.rows[1][4]).toBe("");
    expect(mapCsv(data, mapping)).toEqual([
      { id: "#0001", stage: 'Ready, "approved"', at: Date.UTC(2026, 4, 1) },
      { id: "#0001", stage: "Shipped", at: Date.UTC(2026, 4, 3) },
    ]);
  });

  it("requires distinct mapped columns and leaves unrecognized columns for manual selection", () => {
    const data = parseCsvFile("Number,State,Event-Time\ra,Open,2026-05-01\ra,Closed,2026-05-02");
    const mapping = suggestMapping(data.columns);
    expect(mapping).toEqual({ id: "", stage: "State", at: "Event-Time" });
    expect(() => mapCsv(data, mapping)).toThrow(InputError);
    expect(() => mapCsv(data, { ...mapping, id: "State" })).toThrow(InputError);
    expect(mapCsv(data, { ...mapping, id: "Number" })).toEqual(normalizeRows([first, second]));
  });

  it.each([
    "", header, "id,stage\na,Open", "id,,date\na,b,c", "id, id ,date\na,b,c",
    "id,st\u202eage,date\na,b,c", "id,stage,date\na,b\0,c", "id,stage,date\na,b\uFFFD,c",
    'id,stage,date\na,"b,c', 'id,stage,date\na,b",c', 'id,stage,date\na,"b"x,c',
    "id,stage,date\na,b,c\nd,e", "id,stage,date\na,b,c,d",
  ])("rejects malformed input (%#)", (text) => {
    expect(() => parseCsvFile(text)).toThrow(InputError);
  });

  it("bounds UTF-8 bytes, column count, header length and event count before mapping", () => {
    expect(() => parseCsvFile(header + "\na,b," + "é".repeat(MAX_FILE_BYTES / 2))).toThrow(/2 MiB/);
    expect(() => parseCsvFile(Array.from({ length: 101 }, (_, i) => i).join(","))).toThrow(/100 columns/);
    expect(() => parseCsvFile("a,b," + "c".repeat(129) + "\nx,y,z")).toThrow(/header/);
    expect(() => parseCsvFile(header + "\na,b,c".repeat(MAX_EVENTS + 1))).toThrow(/10,000/);
  });
});

describe("Flowprint shared input checks", () => {
  it("preserves source order and singletons, distinguishes opaque IDs and trims stage names", () => {
    const rows = [
      ["__proto__", " Réparé ", "2026-05-02"],
      ["constructor", "開封", "2026-05-02"],
      ["__proto__", "開始", "2026-05-01"],
    ];
    expect(normalizeRows(rows)).toEqual([
      { id: "#0001", stage: "Réparé", at: Date.UTC(2026, 4, 2) },
      { id: "#0002", stage: "開封", at: Date.UTC(2026, 4, 2) },
      { id: "#0001", stage: "開始", at: Date.UTC(2026, 4, 1) },
    ]);
  });

  it("interprets zone-less dates as UTC and accepts Postgres offsets and fractional seconds", () => {
    const times = ["2024-02-29", "2024-02-29T00:01", "2024-02-29 01:02:03.123456+00",
      "2024-02-29T01:00:00-0330", "2024-03-01T00:00:00+05:30"];
    expect(normalizeRows(times.map((time) => ["a", "Step", time])).map(({ at }) => new Date(at).toISOString())).toEqual([
      "2024-02-29T00:00:00.000Z", "2024-02-29T00:01:00.000Z", "2024-02-29T01:02:03.123Z",
      "2024-02-29T04:30:00.000Z", "2024-02-29T18:30:00.000Z",
    ]);
  });

  it.each([null, "01/02/26", "0000-01-01", "2026-02-29", "2026-04-31", "2026-02-01 24:00",
    "2026-01-01T01:60", "2026-01-01T01:00:60", "2026-01-01T00:00+14:01", "2026-01-01T00:00+00:60",
  ])("rejects an ambiguous or invalid time (%#)", (time) => {
    expect(() => normalizeRows([first, ["a", "Next", time]])).toThrow(/Data row 2 needs a valid ISO timestamp/);
  });

  it.each([null, "", "  ", "a\n", "a".repeat(257)])("requires a bounded case ID (%#)", (id) => {
    expect(() => normalizeRows([first, second, [id, "Stage", "2026-01-01"]])).toThrow(/case ID/);
  });

  it.each([null, " ", "a\u202eb", "line\nbreak", "a ".repeat(25), "=formula", "+formula",
    "<svg onload=alert(1)>", "https://private.test", "person@example.test", "Bearer value", "ghp_example",
    "github_pat_example", "sk_live_example", "rk_live_example", "ASIA0123456789ABCDEF", "AKIA0123456789ABCDEF",
  ])("rejects unsafe labels without repeating the supplied string (%#)", (stage) => {
    expect(() => normalizeRows([first, ["a", stage, "2026-05-02"]])).toThrow(
      /^Data row 2 needs a short, public stage name of up to 48 characters\. Remove links, secrets and special symbols\.$/,
    );
  });

  it("requires an actual journey and rejects ambiguous ordering even if only sub-milliseconds differ", () => {
    expect(() => normalizeRows([])).toThrow(/repeats/);
    expect(() => normalizeRows([first, ["b", "Open", first[2]]])).toThrow(/repeats/);
    expect(() => normalizeRows([first, ["a", "Closed", "2026-05-01T01:00:00.0009+01:00"]])).toThrow(/repeats a time/);
  });

  it("enforces the shared row, stage and per-case limits without truncating", () => {
    expect(() => normalizeRows(Array(MAX_EVENTS + 1).fill(first))).toThrow(/10,000/);
    const stages = Array.from({ length: 41 }, (_, i) => [String(i % 2), `Step ${i}`, new Date(i).toISOString()]);
    expect(normalizeRows(stages.slice(0, 40))).toHaveLength(40);
    expect(() => normalizeRows(stages)).toThrow(/40 distinct stages/);
    const loop = Array.from({ length: 33 }, (_, i) => ["a", "Next", new Date(i).toISOString()]);
    expect(normalizeRows(loop.slice(0, 32))).toHaveLength(32);
    expect(() => normalizeRows(loop)).toThrow(/32 events per case/);
  });
});
