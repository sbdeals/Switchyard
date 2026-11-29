import { describe, expect, it } from "vitest";
import { managedAppPort, removeManagedAppPortMarker, withManagedAppPort } from "./app-port-env";
import { setDotenvValue } from "./dotenv-raw";
import { variableValues } from "./shared-variables";

const managed = (port: number) => `PORT=${port} # Switchyard-provided PORT (managed:${port})`;

describe("Switchyard-provided PORT", () => {
  it.each([undefined, null, ""])("injects an absent PORT into %j", (env) => {
    expect(withManagedAppPort(env, 3000)).toBe(managed(3000));
    expect(managedAppPort(withManagedAppPort(env, 3000))).toBe(3000);
    expect(variableValues(withManagedAppPort(env, 3000)).PORT).toBe("3000");
  });

  it.each(["\n", "\r\n", "\r"])("preserves existing bytes and %j newline style when injecting", (newline) => {
    const before = `# Settings${newline}TOKEN=' keep quoting ' # keep spacing${newline}`;
    expect(withManagedAppPort(before, 8000)).toBe(`${before}${managed(8000)}${newline}`);
    expect(withManagedAppPort(before.slice(0, -newline.length), 8000))
      .toBe(`${before}${managed(8000)}`);
  });

  it("updates only the managed value and marker, retaining surrounding formatting", () => {
    const before = `# start\r\nKEEP='literal' # note\r\n  ${managed(3000)}  \r\n\r\n# end`;
    const updated = withManagedAppPort(before, 5006);
    expect(updated).toBe(before.replace(managed(3000), managed(5006)));
    expect(managedAppPort(updated)).toBe(5006);
    expect(withManagedAppPort(updated, 5006)).toBe(updated);
  });

  it.each([
    "PORT=5006", "export PORT='5006'", 'PORT="5006"', "PORT=`5006`",
    " PORT = 5006 # user port", "PORT: 5006", "PORT=", 'PORT=""',
    "PORT=invalid", "PORT=0", "PORT=65536", "PORT=1.2", 'PORT="unclosed',
    "PORT=${{project.APP_PORT}}", "PORT=${APP_PORT}",
  ])("never replaces a user's assignment: %s", (env) => {
    expect(withManagedAppPort(env, 3000)).toBe(env);
    expect(managedAppPort(env)).toBeUndefined();
  });

  it.each([
    `${managed(3000)}\nPORT=5006`,
    `PORT=5006\n${managed(3000)}`,
    `${managed(3000)}\n${managed(3000)}`,
  ])("does not claim ownership of duplicate PORT assignments", (env) => {
    expect(managedAppPort(env)).toBeUndefined();
    const updated = withManagedAppPort(env, 8000);
    expect(variableValues(updated)).toEqual(variableValues(env));
    expect(updated).not.toContain("Switchyard-provided");
  });

  it("releases ownership when the user edits PORT without removing its comment", () => {
    const edited = setDotenvValue(managed(3000), "PORT", "5006");
    expect(managedAppPort(edited)).toBeUndefined();
    const saved = withManagedAppPort(edited, 8000);
    expect(variableValues(saved).PORT).toBe("5006");
    expect(saved).not.toContain("Switchyard-provided");
    const changedBack = setDotenvValue(saved, "PORT", "3000");
    expect(managedAppPort(changedBack)).toBeUndefined();
    expect(withManagedAppPort(changedBack, 8000)).toBe(changedBack);
  });

  it.each([
    "PORT=3000 # Switchyard-provided PORT (managed:8000)",
    'PORT="3000" # Switchyard-provided PORT (managed:3000)',
    "PORT=${{project.APP_PORT}} # Switchyard-provided PORT (managed:3000)",
    "PORT=65536 # Switchyard-provided PORT (managed:65536)",
    "PORT=3000\n# Switchyard-provided PORT (managed:3000)",
  ])("requires an unchanged valid literal and its own inline marker", (env) => {
    expect(managedAppPort(env)).toBeUndefined();
    const updated = withManagedAppPort(env, 8000);
    expect(variableValues(updated)).toEqual(variableValues(env));
    expect(managedAppPort(updated)).toBeUndefined();
  });

  it("makes an explicit row edit user-owned even when its value is unchanged", () => {
    const env = `${managed(3000)}\nKEEP=value # retained`;
    const edited = removeManagedAppPortMarker(env);
    expect(variableValues(edited)).toEqual(variableValues(env));
    expect(edited).toContain("KEEP=value # retained");
    expect(managedAppPort(edited)).toBeUndefined();
    expect(withManagedAppPort(edited, 8000)).toBe(edited);
  });

  it("does not strip marker text from multiline values or other comments", () => {
    const env = `TEXT="${managed(3000)}"\nPORT=5006 # my comment\n# Switchyard-provided PORT (managed:3000)`;
    expect(removeManagedAppPortMarker(env)).toBe(env);
  });

  it.each(['"', "'", "`"])("ignores PORT and marker text inside multiline %s quotes", (quote) => {
    const before = `MULTI=${quote}first\n${managed(3000)}\nCLOSED=value${quote}\nKEY=kept`;
    expect(managedAppPort(before)).toBeUndefined();
    const injected = withManagedAppPort(before, 8000);
    expect(injected).toBe(`${before}\n${managed(8000)}`);
    expect(variableValues(injected).MULTI).toBe(variableValues(before).MULTI);
    expect(managedAppPort(injected)).toBe(8000);
  });

  it("does not claim a marker in another variable's value or a standalone comment", () => {
    const before = `# ${managed(5006)}\nDESCRIPTION='${managed(3000)}'`;
    expect(managedAppPort(before)).toBeUndefined();
    expect(withManagedAppPort(before, 8000)).toBe(`${before}\n${managed(8000)}`);
  });

  it.each([0, -1, 65536, 1.5, NaN, Infinity])("rejects invalid resolved ports (%s)", (port) => {
    expect(() => withManagedAppPort("", port)).toThrow("Port must be a whole number between 1 and 65535.");
  });
});
