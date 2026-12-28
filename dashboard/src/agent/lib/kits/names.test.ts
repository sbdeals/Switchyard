import { describe, expect, it } from "vitest";
import { meantBy, oneOf } from "./names";

const films = ["The Paper Boat", "Journey Into the Spiral", "Alien", "Aliens", "Ali", "Amélie"];
const find = (wish: string, all = films) => meantBy(wish, all, (name) => name, ["film", "movie", "watch"]);

describe("finding what somebody means", () => {
  it.each([["the paper boat", "The Paper Boat"], ["Papr boat", "The Paper Boat"], ["the spiral film", "Journey Into the Spiral"], ["amelie", "Amélie"], ["Alien", "Alien"], ["aliens", "Aliens"]])("“%s” is %s", (wish, film) => {
    expect(find(wish)).toEqual([film]);
  });

  it("finds nothing rather than something else", () => {
    expect(find("Titanic")).toEqual([]);
    expect(find("the film")).toEqual([]);
    expect(find("")).toEqual([]);
  });

  it("says so when more than one fits", () => {
    const lamps = ["Bedroom Bedside lamp", "Living Room Floor lamp", "Living Room Reading lamp", "Garage door"];
    expect(find("lamp in the living room", lamps)).toEqual(["Living Room Floor lamp", "Living Room Reading lamp"]);
    expect(find("bedside lamp", lamps)).toEqual(["Bedroom Bedside lamp"]);
    expect(find("garage", lamps)).toEqual(["Garage door"]);
  });

  it("lists names as people do", () => {
    expect([oneOf([]), oneOf(["A"]), oneOf(["A", "B", "C"])]).toEqual(["", "A", "A, B or C"]);
  });
});
