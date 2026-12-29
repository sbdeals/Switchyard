import { describe, expect, it } from "vitest";
import { projectsLine } from "./doors";

const projects = [{ id: "1", name: "Bakery" }, { id: "2", name: "Home" }, { id: "3", name: "Office" }];

describe("the door to the projects", () => {
  it("says which ones the assistant may work in", () => {
    expect(projectsLine("all", projects)).toBe("It may work in all of them, in new ones as well.");
    expect(projectsLine(["1"], projects)).toBe("It may work in Bakery. The others don't exist for it.");
    expect(projectsLine(["1", "3"], projects)).toBe("It may work in Bakery and Office. The others don't exist for it.");
    expect(projectsLine(["1", "2", "3"], projects)).toBe("It may work in Bakery, Home, and Office. New ones stay closed.");
  });

  it("counts only what is still there", () => {
    expect(projectsLine([], projects)).toBe("It may work in none of them, and sees no app.");
    expect(projectsLine(["gone"], projects)).toBe("It may work in none of them, and sees no app.");
    expect(projectsLine([], [])).toBe("There are none yet.");
    expect(projectsLine("all", [])).toBe("There are none yet. It may work in all that you make.");
  });
});
