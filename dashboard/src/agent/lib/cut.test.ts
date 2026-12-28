import { describe, expect, it } from "vitest";
import { beginningOf, endOf } from "./cut";

describe("a text that is too long", () => {
  it.each([
    ["gone gone gone", 14, "gone gone gone"], ["gone gone gone", 20, "gone gone gone"], ["gone gone gone", 10, "gone gone "], ["gone gone gone", 9, "gone gone"], ["gone gone gone", 7, "gone "],
    ["exec: node --login=Plum-Cake-7741-tray shop", 30, "exec: node --login="], ['{"mail":"Plum-Cake-7741-tray"}', 20, '{"mail":"'], ["https://db/?key=p%40ss&w=1", 20, "https://db/?key="],
    ["Plum-Cake-7741-tray", 8, ""],
    // Written without spaces.
    ["ページが見つかりません", 5, "ページが見"],
  ])("isn't cut inside of a word: %s, %i", (text, length, beginning) => {
    expect(beginningOf(text, length)).toBe(beginning);
  });

  it("isn't either where its end is what counts", () => {
    expect(endOf("Plum-Cake-7741-tray is wrong", 17)).toBe(" is wrong");
    expect(endOf("it is wrong", 8)).toBe("is wrong");
    expect(endOf("it is wrong", 20)).toBe("it is wrong");
  });
});
