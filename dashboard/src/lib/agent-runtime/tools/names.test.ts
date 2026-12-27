import { describe, expect, it } from "vitest";
import { meantBy, oneOf, sameName, wordsOf } from "./names";

describe("kit name matching", () => {
  const names = ["The Paper Boat", "Journey Into the Spiral", "Alien", "Aliens", "Ali", "Amélie"];
  const find = (wish: string) => meantBy(wish, names, (name) => name, ["film", "movie"]);

  it.each([
    ["the paper boat", "The Paper Boat"], ["Papr boat", "The Paper Boat"], ["the spiral film", "Journey Into the Spiral"],
    ["amelie", "Amélie"], ["Alien", "Alien"], ["aliens", "Aliens"],
  ])("matches %s without losing exact matches", (wish, name) => {
    expect(find(wish)).toEqual([name]);
  });

  it("does not guess for missing or unrelated phrases", () => {
    for (const wish of ["", "  ", "???", "Titanic", "the film"]) expect(find(wish)).toEqual([]);
  });

  it("keeps ties available for clarification", () => {
    const choices = ["Living Room Floor lamp", "Living Room Reading lamp", "Garage door"];
    expect(meantBy("lamp in the living room", choices, (text) => text)).toEqual(choices.slice(0, 2));
    expect(oneOf(choices)).toBe("Living Room Floor lamp, Living Room Reading lamp or Garage door");
    expect(oneOf(["A"])).toBe("A");
    expect(oneOf([])).toBe("");
  });

  it("normalizes punctuation and diacritics in multilingual names", () => {
    expect(sameName("Café-Lampe", "cafe lampe")).toBe(true);
    expect(wordsOf("Tür 3 / 東京")).toEqual(["tur", "3", "東京"]);
  });
});
