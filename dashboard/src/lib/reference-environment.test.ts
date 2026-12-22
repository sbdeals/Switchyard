import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { filledInLinks, linkedAppNames, readReferenceEnvironment, storeReferenceEnvironment } from "./reference-environment";
import { variableValues } from "./shared-variables";

const prefix = "# switchyard:reference-source:v1:";

function encodedMetadata(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

describe("reference environment persistence", () => {
  it.each(["", "KEY=value", "KEY=value\n", "# comment\r\nKEY='value'\r\n"])("leaves an unchanged environment byte-for-byte intact: %j", (source) => {
    expect(storeReferenceEnvironment(source, source)).toBe(source);
    expect(readReferenceEnvironment(source)).toBe(source);
  });

  it("round-trips comments, quoting, multiline values, unicode, and mixed line endings", () => {
    const source = "# café 🌱\r\n\r\nexport URL = '${{Postgres.DATABASE_URL}}' # keep\nMULTILINE=\"one\r\ntwo\"\r\nESCAPED='literal\\n'\r\n";
    const resolved = source.replace("${{Postgres.DATABASE_URL}}", "postgresql://db:secret@postgres-internal:5432/app");
    const stored = storeReferenceEnvironment(source, resolved);

    expect(readReferenceEnvironment(stored)).toBe(source);
    expect(variableValues(stored)).toEqual(variableValues(resolved));
    expect(storeReferenceEnvironment(readReferenceEnvironment(stored), resolved)).toBe(stored);
  });

  it.each(["", "\n", "\r\n", "\r", "\n\n"])("preserves the exact runtime bytes with %j trailing characters", (ending) => {
    const source = `URL=\${{Postgres.DATABASE_URL}}${ending}`;
    const resolved = `URL=postgresql://internal/app${ending}`;
    const stored = storeReferenceEnvironment(source, resolved);
    expect(stored.slice(0, stored.indexOf(prefix))).toBe(`${resolved}\n`);
    expect(readReferenceEnvironment(stored)).toBe(source);
  });

  it("stores only the user's source, checksums, app names and places in the manifest, without resolved secrets", () => {
    const source = "URL=${{Postgres.DATABASE_URL}}\nPASSWORD=${{Postgres.PGPASSWORD}}\nMODE=plain";
    const resolved = "URL=postgresql://db:resolved-only-password@internal/app\nPASSWORD=resolved-only-password\nMODE=plain";
    const stored = storeReferenceEnvironment(source, resolved, new Map([["postgres", "postgres-zd9k"]]), new Map([["postgres-zd9k.PGPASSWORD", "resolved-only-password"]]));
    const payload = stored.slice(stored.indexOf(prefix) + prefix.length).trim();
    const decoded = Buffer.from(payload, "base64url").toString("utf8");
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

    expect(JSON.parse(decoded)).toEqual({
      source,
      sha256: sha256(resolved),
      values: { URL: sha256("postgresql://db:resolved-only-password@internal/app"), PASSWORD: sha256("resolved-only-password") },
      appNames: { postgres: "postgres-zd9k" },
      links: [["postgres-zd9k.PGPASSWORD", "URL", 16, 22], ["postgres-zd9k.PGPASSWORD", "PASSWORD", 0, 22]],
      check: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(decoded).not.toContain("resolved-only-password");
    expect(readReferenceEnvironment(stored)).not.toContain("resolved-only-password");
  });

  it.each([
    "not-json",
    encodedMetadata(null),
    encodedMetadata([]),
    encodedMetadata({ source: "URL=${{db.URL}}" }),
    encodedMetadata({ source: 12, sha256: createHash("sha256").update("URL=runtime").digest("hex") }),
    encodedMetadata({ source: "URL=${{db.URL}}", sha256: "invalid" }),
    encodedMetadata({ source: "URL=${{db.URL}}", sha256: "a".repeat(64), values: null }),
    encodedMetadata({ source: "", sha256: "a".repeat(64), values: { URL: createHash("sha256").update("runtime").digest("hex") } }),
    encodedMetadata({ source: `${prefix}nested`, sha256: "a".repeat(64) }),
    "!!!invalid!!!",
    "ab",
    "",
  ])("takes the variables as they are when the comment cannot be used: %j", (payload) => {
    expect(readReferenceEnvironment(`URL=runtime\n${prefix}${payload}\n`)).toBe("URL=runtime");
  });

  it("remembers the app names behind the links, and ignores a comment it cannot use", () => {
    const names = new Map([["postgres", "postgres-zd9k"]]);
    const stored = storeReferenceEnvironment("URL=${{Postgres.DATABASE_URL}}", "URL=postgresql://internal/app", names);
    expect(linkedAppNames(`${stored}ADDED=1`)).toEqual(names);
    expect(linkedAppNames(`URL=a\n${prefix}${encodedMetadata({ source: "", appNames: { a: "b", c: 1 } })}`)).toEqual(new Map([["a", "b"]]));
    for (const text of ["", "URL=a", stored.slice(0, -20), `${prefix}${encodedMetadata({ source: "" })}`, `${prefix}%%%`]) {
      expect(linkedAppNames(text)).toEqual(new Map());
    }
  });

  it("reserves manifest comments instead of accepting ambiguous user source", () => {
    expect(() => storeReferenceEnvironment(`${prefix}user-comment`, "URL=resolved"))
      .toThrow("comment is reserved");
    expect(() => storeReferenceEnvironment("URL=${{db.URL}}", `URL=resolved\n${prefix}user-comment`))
      .toThrow("comment is reserved");
  });

  it("takes over the filled-in values when the comment was removed", () => {
    expect(readReferenceEnvironment("URL=adopted-external-value\n")).toBe("URL=adopted-external-value\n");
  });
});

describe("variables changed outside the dashboard", () => {
  const url = "postgresql://app:pw@db:5432/app";
  const source = "# my app\nURL='${{Postgres.DATABASE_URL}}' # database\nHOST=${{Postgres.PGHOST}}\nMODE=old-mode\n";
  const stored = storeReferenceEnvironment(source, `# my app\nURL=${url} # database\nHOST=db\nMODE=old-mode\n`);
  const comment = stored.slice(stored.indexOf(prefix)).trimEnd();
  const links = { URL: "${{Postgres.DATABASE_URL}}", HOST: "${{Postgres.PGHOST}}" };

  it.each<[string, string, Record<string, string>]>([
    ["nothing but a blank line", `${stored}\n`, { ...links, MODE: "old-mode" }],
    ["a variable added after the comment", `${stored}NEW=1\n`, { ...links, MODE: "old-mode", NEW: "1" }],
    ["a variable added on top", `NEW=1\n${stored}`, { ...links, MODE: "old-mode", NEW: "1" }],
    ["another variable changed", stored.replace("old-mode", "new-mode"), { ...links, MODE: "new-mode" }],
    ["another variable removed", stored.replace("MODE=old-mode\n", ""), links],
    ["a linked variable changed", stored.replace(url, "mine"), { URL: "mine", HOST: links.HOST, MODE: "old-mode" }],
    ["a linked variable emptied", stored.replace(url, ""), { URL: "", HOST: links.HOST, MODE: "old-mode" }],
    ["a linked variable removed", stored.replace(`URL=${url} # database\n`, ""), { HOST: links.HOST, MODE: "old-mode" }],
    ["a linked variable renamed", stored.replace("HOST=", "DB_HOST="), { URL: links.URL, DB_HOST: "db", MODE: "old-mode" }],
    ["two linked variables swapped", stored.replace(url, "db").replace("HOST=db", `HOST=${url}`), { URL: "db", HOST: url, MODE: "old-mode" }],
    ["another order", `MODE=old-mode\nHOST=db\nURL=${url}\n${comment}\n`, { ...links, MODE: "old-mode" }],
    ["other quotes", stored.replace("HOST=db", "export HOST = \"db\" # host"), { ...links, MODE: "old-mode" }],
    ["Windows line endings", stored.replace(/\n/g, "\r\n"), { ...links, MODE: "old-mode" }],
    ["a linked variable set again with another value", `${stored}URL=mine\n`, { URL: "mine", HOST: links.HOST, MODE: "old-mode" }],
    ["a linked variable listed twice with the same value", `${stored}URL=${url}\n`, { ...links, MODE: "old-mode" }],
    ["the comment on top", `${comment}\nURL=${url}\nHOST=db\n`, links],
    ["the comment indented", stored.replace(prefix, `  ${prefix}`), { ...links, MODE: "old-mode" }],
    ["the comment twice", `${stored}${comment}\n`, { ...links, MODE: "old-mode" }],
    ["the comment cut short", stored.slice(0, -40), { URL: url, HOST: "db", MODE: "old-mode" }],
    ["only the start of the comment left", stored.replace(comment, prefix), { URL: url, HOST: "db", MODE: "old-mode" }],
    ["a newer kind of comment", stored.replace(":v1:", ":v2:"), { URL: url, HOST: "db", MODE: "old-mode" }],
  ])("reads the current text after %s", (_change, text, expected) => {
    const read = readReferenceEnvironment(text);
    expect({ ...variableValues(read) }).toEqual(expected);
    expect(read).not.toContain("switchyard:reference-source");
    // What was read can be stored and read again.
    expect({ ...variableValues(readReferenceEnvironment(storeReferenceEnvironment(read, `${read}\nFILLED=1`))) }).toEqual(expected);
  });

  it("takes the filled-in values when the comment was damaged, wherever that is", () => {
    const names = new Map([["postgres", "postgres-zd9k"]]);
    const places = new Map([["postgres-zd9k.PGHOST", "db"]]);
    const intact = storeReferenceEnvironment("URL=${{Postgres.DATABASE_URL}}\nHOST=${{Postgres.PGHOST}}\n", `URL=${url}\nHOST=db\n`, names, places);
    const code = intact.indexOf(prefix) + prefix.length;
    let ignored = 0;
    for (let at = code; at < intact.length - 1; at++) {
      for (const [removed, added] of [[1, intact[at] === "A" ? "B" : "A"], [1, ""], [4, ""], [40, ""]] as const) {
        const damaged = intact.slice(0, at) + added + intact.slice(at + removed).trimEnd();
        const read = { ...variableValues(readReferenceEnvironment(damaged)) };
        if (read.URL === links.URL) {
          // The part that matters is still there, for example only a spare bit has changed.
          expect([read, linkedAppNames(damaged), filledInLinks(damaged)]).toEqual([links, names, places]);
        } else {
          ignored++;
          expect([read, linkedAppNames(damaged), filledInLinks(damaged)]).toEqual([{ URL: url, HOST: "db" }, new Map(), new Map()]);
        }
      }
    }
    expect(ignored).toBeGreaterThan((intact.length - code) * 3);
  });

  it("keeps comments, line breaks and other text as they are now", () => {
    expect(readReferenceEnvironment(`${stored.replace("# my app", "# renamed\r\n")}NEW='a # b'\n`))
      .toBe("# renamed\r\n\nURL=${{Postgres.DATABASE_URL}} # database\nHOST=${{Postgres.PGHOST}}\nMODE=old-mode\nNEW='a # b'\n");
    expect(readReferenceEnvironment(`${storeReferenceEnvironment("URL=${{db.URL}}", "URL=filled-in")}NEW=1`))
      .toBe("URL=${{db.URL}}\nNEW=1");
    // Repeated changes don't pile up blank lines.
    expect(readReferenceEnvironment(stored.replace("old-mode", "new-mode"))).toBe(source.replace("old-mode", "new-mode").replaceAll("'", ""));
  });

  it("never takes an old value from the comment", () => {
    const secrets = "URL=${{db.URL}}\nTOKEN=old-token\nTOKEN_COPY='old-token'\n";
    const text = storeReferenceEnvironment(secrets, secrets.replace("${{db.URL}}", "filled-in"));
    for (const edited of [text.replaceAll("old-token", "new-token"), text.replace(/^TOKEN.*\n/gm, ""), `${text}TOKEN=new\nTOKEN_COPY=new\n`]) {
      expect(Object.values(variableValues(readReferenceEnvironment(edited)))).not.toContain("old-token");
      expect(variableValues(readReferenceEnvironment(edited)).URL).toBe("${{db.URL}}");
    }
  });

  it.each([
    ["several lines", "KEY=\"first\n${{db.CERT}}\nlast\"\n", "KEY='first\n# not a comment\nlast'\n"],
    ["a hash sign", "KEY='#${{db.PGPASSWORD}}'\n", "KEY='#pa#ss'\n"],
    ["quotes", "KEY=`it's \"${{db.PGPASSWORD}}\"`\n", "KEY=`it's \"p'w\"`\n"],
    ["escaped line breaks", "KEY=\"first\\n${{db.PGHOST}}\"\n", "KEY='first\nhost'\n"],
  ])("keeps a link inside a value with %s", (_kind, original, filled) => {
    const text = storeReferenceEnvironment(original, filled);
    expect(readReferenceEnvironment(text)).toBe(original);
    expect({ ...variableValues(readReferenceEnvironment(`${text}NEW=1\n`)) }).toEqual({ ...variableValues(original), NEW: "1" });
    expect(variableValues(readReferenceEnvironment(`${text}KEY='mine # \n2'\n`)).KEY).toBe("mine # \n2");
  });

  it("follows the last line when the same variable is there twice", () => {
    const twice = "URL=first\nURL=${{db.URL}}\n";
    const text = storeReferenceEnvironment(twice, "URL=first\nURL=filled-in\n");
    expect(readReferenceEnvironment(`${text}NEW=1\n`)).toBe("URL=first\nURL=${{db.URL}}\nNEW=1\n");
    expect(variableValues(readReferenceEnvironment(text.replace("URL=filled-in\n", ""))).URL).toBe("first");
    expect(variableValues(readReferenceEnvironment("URL=filled-in\nURL=first\n" + text.slice(text.indexOf(prefix)))).URL).toBe("first");
  });

  it("keeps the filled-in value of a link that uses a variable removed elsewhere", () => {
    const chain = "HOST=${{db.PGHOST}}\nURL=http://${{HOST}}/${{db.PGUSER}}\nMODE=a\n";
    const text = storeReferenceEnvironment(chain, "HOST=db\nURL=http://db/app\nMODE=a\n");
    expect({ ...variableValues(readReferenceEnvironment(text.replace("MODE=a", "MODE=b"))) })
      .toEqual({ HOST: "${{db.PGHOST}}", URL: "http://${{HOST}}/${{db.PGUSER}}", MODE: "b" });
    expect({ ...variableValues(readReferenceEnvironment(text.replace("HOST=db\n", ""))) }).toEqual({ URL: "http://db/app", MODE: "a" });
    // Changed is not removed: the link then uses the new value.
    expect({ ...variableValues(readReferenceEnvironment(text.replace("HOST=db\n", "HOST=mine\n"))) })
      .toEqual({ HOST: "mine", URL: "http://${{HOST}}/${{db.PGUSER}}", MODE: "a" });
  });

  it("tells what each link stood for, as long as a variable still has that value", () => {
    const source = "URL=redis://${{Cache.USER}}:${{Cache.PASSWORD}}@cache\nPASSWORD='${{Cache.PASSWORD}}'\nMODE=plain\nOWN=${{MODE}}\nEMPTY=${{Cache.NOTHING}}";
    const filled = "URL=redis://app:p@ss word@cache\nPASSWORD='p@ss word'\nMODE=plain\nOWN=${{MODE}}\nEMPTY=";
    const links = new Map([["cache-1.USER", "app"], ["cache-1.PASSWORD", "p@ss word"], ["cache-1.NOTHING", ""]]);
    const stored = storeReferenceEnvironment(source, filled, new Map(), links);
    expect(filledInLinks(stored)).toEqual(links);
    expect(filledInLinks(`# moved\n${stored}ADDED=1\n`)).toEqual(links);
    // A value that somebody changed is no longer what the link stands for.
    expect([...filledInLinks(stored.replace("//app:", "//changed:")).keys()]).toEqual(["cache-1.PASSWORD", "cache-1.NOTHING"]);
    expect([...filledInLinks(stored.replaceAll("p@ss word", "changed")).keys()]).toEqual(["cache-1.NOTHING"]);
    for (const text of ["", source, filled, stored.slice(0, -20), storeReferenceEnvironment(source, filled)]) expect(filledInLinks(text)).toEqual(new Map());
  });
});
