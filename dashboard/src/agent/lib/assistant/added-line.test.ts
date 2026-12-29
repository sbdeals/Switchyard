import { expect, it } from "vitest";
import { wordsAndFiles, withFiles } from "./added-line";

it("puts files below the words, and finds them there again", () => {
  const text = withFiles("Put these with my papers\nplease ", ["power bill.pdf", "photo [1].jpg"]);
  expect(text).toBe("Put these with my papers\nplease\n[Added file: power bill.pdf]\n[Added file: photo [1].jpg]");
  expect(wordsAndFiles(text)).toEqual({ words: "Put these with my papers\nplease", files: ["power bill.pdf", "photo [1].jpg"] });
  expect(wordsAndFiles(withFiles("", ["a.pdf"]))).toEqual({ words: "", files: ["a.pdf"] });
  expect(wordsAndFiles("[Added file: a.pdf]\nWhat is this?")).toEqual({ words: "[Added file: a.pdf]\nWhat is this?", files: [] });
  expect(wordsAndFiles("")).toEqual({ words: "", files: [] });
});
