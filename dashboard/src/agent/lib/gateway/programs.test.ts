import { describe, expect, it } from "vitest";
import { PROGRAMS, rightsText, setupFor, tunnelLine, worksOnlyHere } from "./programs";

const KEY = `swy_${"a".repeat(43)}`;
const ADDRESS = "http://localhost:3001/api/agent/mcp";
const headers = { Authorization: `Bearer ${KEY}` };

describe.each(["unix", "windows"] as const)("external assistant settings on %s", (system) => {
  const file = (path: string) => system === "windows" ? `%USERPROFILE%\\${path.replaceAll("/", "\\")}` : `~/${path}`;

  it("leaves trust, tool approvals and existing connections to the client", () => {
    for (const { kind } of PROGRAMS) {
      const setup = setupFor(kind, ADDRESS, KEY, system);
      if (kind === "other" || kind === "t3-code") {
        expect(setup).toBeNull();
        continue;
      }
      expect(setup?.value).toContain(ADDRESS);
      expect(setup?.value).toContain(headers.Authorization);
      expect(setup?.value).not.toMatch(/https?:\/\/[^\s"']*swy_/);
      expect(setup?.value).not.toMatch(/trust|approval|mcp remove|Add-Content|>>/i);
    }
  });

  it("only adds a Claude server and never removes an existing one", () => {
    expect(setupFor("claude-code", ADDRESS, KEY, system)).toEqual({
      file: file(".claude.json"),
      value: `claude mcp add --transport http --scope user switchyard '${ADDRESS}' --header 'Authorization: Bearer ${KEY}'`,
    });
    expect(setupFor("claude-code", "https://example.test/'", KEY, system)).toBeNull();
  });

  it("shows only the Codex connection and timeout for review", () => {
    expect(setupFor("codex", ADDRESS, KEY, system)).toEqual({
      file: file(".codex/config.toml"),
      value: `[mcp_servers.switchyard]\nurl = "${ADDRESS}"\nhttp_headers = { Authorization = "Bearer ${KEY}" }\ntool_timeout_sec = 3600`,
    });
  });

  it("uses each JSON client's HTTP settings without overwriting server policies", () => {
    const gemini = setupFor("gemini-cli", ADDRESS, KEY, system)!;
    expect(gemini.file).toBe(file(".gemini/settings.json"));
    expect(JSON.parse(gemini.value)).toEqual({ mcpServers: { switchyard: { httpUrl: ADDRESS, headers, timeout: 3_600_000 } } });
    const cursor = setupFor("cursor", ADDRESS, KEY, system)!;
    expect(cursor.file).toBe(file(".cursor/mcp.json"));
    expect(JSON.parse(cursor.value)).toEqual({ mcpServers: { switchyard: { url: ADDRESS, headers } } });
  });
});

describe("the address", () => {
  it.each(["http://localhost:3001", "http://127.0.0.1:3001", "http://[::1]:3001", "http://switchyard.localhost"])("%s only works on this computer", (origin) => {
    expect(worksOnlyHere(origin)).toBe(true);
  });
  it.each(["https://switchyard.example.com", "http://192.168.1.20:3001", "http://localhost.example.com"])("%s works elsewhere too", (origin) => {
    expect(worksOnlyHere(origin)).toBe(false);
  });

  it("is the same at the other end of a tunnel", () => {
    expect(tunnelLine(3001, "192.0.2.10")).toBe("ssh -N -L 3001:127.0.0.1:3001 you@192.0.2.10");
    expect(tunnelLine(3005, null)).toBe("ssh -N -L 3005:127.0.0.1:3005 you@your-server");
  });
});

describe("what it may do, in words", () => {
  const known = [{ id: "p1", name: "Home" }, { id: "p2", name: "Shop" }, { id: "p3", name: "Office" }];
  it("names the projects, if it knows them", () => {
    expect(rightsText({ access: "work", projects: "all" })).toBe("may work in all projects");
    expect(rightsText({ access: "look", projects: "all" })).toBe("may look at all projects, but change nothing");
    expect(rightsText({ access: "work", projects: ["p2", "p1"] }, known)).toBe("may work in Home and Shop");
    expect(rightsText({ access: "look", projects: ["p1", "p2", "p3"] }, known)).toBe("may look at Home, Shop, and Office, but change nothing");
    expect(rightsText({ access: "work", projects: ["p1"] })).toBe("may work in one project");
    expect(rightsText({ access: "look", projects: ["p1", "p2"] })).toBe("may look at 2 projects, but change nothing");
  });
  it("says so when its projects are gone", () => {
    expect(rightsText({ access: "work", projects: ["old"] }, known)).toBe("sees nothing anymore, because the projects you chose for it are gone");
  });
});
