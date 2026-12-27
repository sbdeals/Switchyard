import { describe, expect, it } from "vitest";
import { withManagedAppPort } from "./app-port-env";
import { variableValues } from "./shared-variables";
import { keepOutsideChanges } from "./variable-merge";

const loaded = "# settings\nA=1\nB='two' # note\nC=3\n";

describe("saving variables that were changed elsewhere since they were loaded", () => {
  it.each([
    ["nothing", loaded, "# mine\nA=1\nC=4", "# mine\nA=1\nC=4"],
    ["only a comment", loaded.replace("settings", "their note"), "# mine\nA=1", "# mine\nA=1"],
    ["one was added", `${loaded}NEW="{\\"x\\": 1}"\n`, `${loaded}MINE=1\n`, `${loaded}MINE=1\nNEW={\\"x\\": 1}\n`],
    ["one was changed", loaded.replace("'two'", "2"), `${loaded}MINE=1\n`, `${loaded.replace("'two'", "2")}MINE=1\n`],
    ["one was removed", loaded.replace("C=3\n", ""), loaded.replace("A=1", "A=mine"), "# settings\nA=mine\nB='two' # note\n"],
    ["both did the same", loaded.replace("A=1", "A=9"), loaded.replace("A=1", "A=9 # why"), loaded.replace("A=1", "A=9 # why")],
  ])("keeps both sides when elsewhere %s", (_change, stored, edited, result) => {
    expect(keepOutsideChanges(loaded, stored, edited)).toBe(result);
  });

  it.each([
    ["changed", loaded.replace("A=1", "A=private-theirs"), loaded.replace("A=1", "A=private-mine")],
    ["removed", loaded.replace("A=1", "A=private-theirs"), loaded.replace("A=1\n", "")],
    ["added", `${loaded}A2=private-theirs`, `${loaded}A2=private-mine`],
  ])("saves nothing when the same variable was %s here too", (_change, stored, edited) => {
    expect(() => keepOutsideChanges(loaded, stored, edited)).toThrow(/^Nothing was saved: A2? was changed somewhere else too\. Reload/);
    expect(() => keepOutsideChanges(loaded, stored, edited)).not.toThrow("private");
  });

  it("leaves the PORT that Switchyard provides to Switchyard, and keeps one that somebody set", () => {
    const edited = `${loaded}MINE=1\n`;
    expect(keepOutsideChanges(loaded, withManagedAppPort(loaded, 3000), edited)).toBe(edited);
    expect(keepOutsideChanges(withManagedAppPort(loaded, 3000), withManagedAppPort(loaded, 8080), withManagedAppPort(edited, 3000)))
      .toBe(withManagedAppPort(edited, 3000));
    expect(keepOutsideChanges(withManagedAppPort(loaded, 3000), `${loaded}PORT=5000\n`, withManagedAppPort(edited, 3000)))
      .toBe(`${edited}PORT=5000\n`);
  });

  it("saves nothing when the other change can't be written here", () => {
    const stored = `${loaded}their.setting=private-theirs\n`;
    expect({ ...variableValues(stored) }).toHaveProperty(["their.setting"]);
    expect(() => keepOutsideChanges(loaded, stored, loaded.replace("A=1", "A=2")))
      .toThrow("Nothing was saved: the variables were changed somewhere else too. Reload the page to see them.");
  });
});
