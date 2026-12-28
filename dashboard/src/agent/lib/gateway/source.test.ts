import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { Refusal } from "../core/route";
import { tarOf } from "../containers";
import { buildOf, unpackSource, zipOf } from "./source";

let folder: string;
const write = (name: string, content: string | Buffer, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  writeFileSync(path.join(folder, name), content, { mode });
};
/** Packed by the real program, as every assistant will do it. */
const pack = (...args: string[]) => execFileSync("tar", ["-C", folder, "-czf", "-", ...(args.length ? args : ["."])], { maxBuffer: 1e9 });

beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "source-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

describe("a folder of source code", () => {
  it("comes in with its files, whatever their names are", async () => {
    const long = `${"deep/".repeat(40)}Größe und Maß.txt`;
    write("index.html", "<h1>Hi</h1>");
    write("empty.txt", "");
    write(long, "long name");
    write("photo.bin", Buffer.from([0, 255, 1, 254]));
    const { files } = await unpackSource(pack());
    expect([...files.keys()].sort()).toEqual([long, "empty.txt", "index.html", "photo.bin"].sort());
    expect(files.get(long)!.toString()).toBe("long name");
    expect([...files.get("photo.bin")!]).toEqual([0, 255, 1, 254]);
    // Not every program packs it as small as it could.
    const plain = execFileSync("tar", ["-C", folder, "-cf", "-", "--format=pax", "."]);
    expect((await unpackSource(plain)).files.size).toBe(4);
  });

  it("leaves out what doesn't belong online, and says what", async () => {
    write("package.json", "{}");
    write(".env", "PASSWORD=hunter2");
    write("api/.env.production", "KEY=1");
    write(".env.example", "PASSWORD=");
    write(".git/config", "x");
    write("web/node_modules/left-pad/index.js", "x");
    write("._package.json", "mac");
    let archive: Buffer;
    if (process.platform === "win32") {
      // A symlink on disk requires privileges, and Windows tar follows junctions.
      // Check the native archive too, then add an actual symlink entry using Python's tar writer.
      expect((await unpackSource(pack())).leftOut.sort()).toEqual([".env", "api/.env.production"]);
      const script = [
        "import sys,tarfile",
        "with tarfile.open(fileobj=sys.stdout.buffer, mode='w|gz') as archive:",
        "    archive.add(sys.argv[1], arcname='.')",
        "    link = tarfile.TarInfo('passwords')",
        "    link.type = tarfile.SYMTYPE",
        "    link.linkname = '/etc/passwd'",
        "    archive.addfile(link)",
      ].join("\n");
      archive = execFileSync("python3", ["-I", "-c", script, folder]);
    } else {
      symlinkSync("/etc/passwd", path.join(folder, "passwords"));
      archive = pack();
    }
    const { files, leftOut } = await unpackSource(archive);
    expect([...files.keys()].sort()).toEqual([".env.example", "package.json"]);
    // tar visits entries in filesystem order. Check exact membership and multiplicity.
    expect([...leftOut].sort()).toEqual([".env", "api/.env.production", "passwords"]);
  });

  it("leaves out every place where programs keep passwords", async () => {
    write("index.html", "<p>");
    // On a case-insensitive filesystem .ENV cannot be a file next to a directory called .env.
    const envFolder = process.platform === "win32" ? "api/.env/production" : ".env/production";
    const closed = [".ENV", envFolder, ".envrc", ".env.local.bak", ".envs/.production/.django", ".ssh/id_rsa", ".aws/credentials", ".netrc", "api/.git-credentials", "api/.pypirc", ".mcp.json", ".dev.vars", ".my.cnf", ".s3cfg", ".docker/config.json", ".terraform/terraform.tfstate"];
    for (const name of closed) write(name, "secret");
    write(".npmrc", "legacy-peer-deps=true");
    write("api/.npmrc", "//registry.npmjs.org/:_authToken=npm_123");
    write(".yarnrc.yml", "npmAuthToken: 123");
    const fine = [".env.local.example", ".htaccess", ".well-known/security.txt", ".vitepress/config.ts", ".docker/nginx.conf", ".dockerignore"];
    for (const name of fine) write(name, "x");
    const { files, leftOut } = await unpackSource(pack());
    expect(leftOut.sort()).toEqual([...closed, "api/.npmrc", ".yarnrc.yml"].sort());
    expect([...files.keys()].sort()).toEqual(["index.html", ".npmrc", ...fine].sort());
  });

  /** Made up. As long as a real one, because a program that works with keys only has the words around it. */
  const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
  const key = (kind = "", before = "") => `-----BEGIN ${kind}PRIVATE KEY-----\n${before}${BODY}\n${BODY}\n-----END ${kind}PRIVATE KEY-----\n`;

  it("leaves out files with keys, by what is in them and by their names", async () => {
    write("index.html", "<p>");
    const closed: Record<string, string> = {
      "prod.env": "DB_PASSWORD=hunter2", "config/production.env": "DB_PASSWORD=hunter2", "config/prod.env.local": "A=1", ".env.js": "module.exports = {}",
      id_rsa: key("OPENSSH "), "keys/id_ed25519": "x", id_ecdsa_old: "x", "serviceAccountKey.json": "{}", "my-service-account.json": "{}", "credentials.json": "{}", credentials: "[default]", "new_user_credentials.csv": "Access key ID,Secret access key", "anna_accessKeys.csv": "Access key ID,Secret access key", "client_secret_12.json": "{}",
      ".htpasswd": "anna:$apr1$x", "nginx/htpasswd": "anna:$apr1$x", "tls/server.key": "x", "store.p12": "x", "store.pfx": "x", "store.jks": "x", "passwords.kdbx": "x", "secrets.yaml": "a: b", "infra/terraform.tfstate": "{}", "terraform.tfstate.backup": "{}", "prod.tfvars": "x = 1", "prod.auto.tfvars.json": "{}",
      // Whatever they are called:
      "server.pem": key("RSA ", "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B2C\n\n"), "both.crt": `-----BEGIN CERTIFICATE-----\n${BODY}\n-----END CERTIFICATE-----\n${key("EC ")}`,
      "notes.txt": `my key:\r\n${key().replaceAll("\n", "\r\n")}`, "firebase.json": JSON.stringify({ type: "service_account", private_key: key() }), "wallet.json": `{ "privateKey": "0x${"4c08".repeat(16)}" }`, "push.json": '{"PRIVATE_KEY":"UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls"}', "token.json": '{"access_token": "ya29.a0", "refresh_token": "1//0gMadeUpMadeUp-L9IrMadeUpMadeUpMadeUp4", "expiry": "2026"}',
      "lib/sign.js": `const KEY = ${JSON.stringify(key())};`, "lib/sign.py": `KEY = ("-----BEGIN PRIVATE KEY-----\\n"\n  "${BODY}\\n")`, "backup.asc": `-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: 2\n\n${BODY}\n`,
    };
    for (const [name, text] of Object.entries(closed)) write(name, text);
    const { files, leftOut } = await unpackSource(pack());
    expect(leftOut.sort()).toEqual(Object.keys(closed).sort());
    expect([...files.keys()]).toEqual(["index.html"]);
  });

  it("doesn't leave out what a normal program needs, although it sounds like a key", async () => {
    const fine: Record<string, string | Buffer> = {
      "index.html": "<p>", "keyboard.js": "x", "src/credentials.ts": "export const credentials = (user) => user;", "src/credentials/page.tsx": "x", "src/id_rsa.ts": "x", "prod.env.js": "module.exports = { NODE_ENV: '\"production\"' }",
      "environment.ts": "x", "src/env.d.ts": "x", "example.env": "PASSWORD=", ".env.example": "PASSWORD=", "id_rsa.pub": "ssh-rsa AAAA", "certs/fullchain.pem": `-----BEGIN CERTIFICATE-----\n${BODY}\n-----END CERTIFICATE-----`,
      "certs/public.key": `-----BEGIN PUBLIC KEY-----\n${BODY}\n-----END PUBLIC KEY-----`, "talk.key": Buffer.from("PK\x03\x04 a presentation"), "config/credentials.yml.enc": "x", "tokens.json": "{}", "token.json": '{"name":"Bun","symbol":"BUN","decimals":18}', "infra/main.tf": "x", "prod.tfvars.example": "x = 1", ".docker/Dockerfile": "x", "oauth.json": '{"refresh_token":"where the server put it"}', "secret-santa.html": "x",
      // Programs that work with keys, words about keys, and the names of fields.
      "lib/pem.js": 'const pem = (body) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;', "README.md": "Paste the text from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY----- here.",
      "locales/en.json": '{"private_key":"Your private key","privateKey":"Private key of this server"}', "schema.json": '{"private_key":{"type":"string"},"private_key_id":"an-id-of-more-than-twenty-letters"}',
      // Where the key is, and the name of the variable that has it.
      "config/default.json": '{"privateKey":"/etc/ssl/private/server.key"}', "config/custom-environment-variables.json": '{"jwt":{"privateKey":"MY_LITTLE_SHOP_JWT_PRIVATE_KEY_BASE64"}}', "config/other.json": '{"privateKey":"${SHOP_JWT_PRIVATE_KEY}"}',
    };
    for (const [name, text] of Object.entries(fine)) write(name, text);
    const { files, leftOut } = await unpackSource(pack());
    expect(leftOut).toEqual([]);
    expect([...files.keys()].sort()).toEqual(Object.keys(fine).sort());
  });

  it("names them when nothing else is there, and looks through a big folder quickly", async () => {
    write("prod.env", "A=1");
    await expect(unpackSource(pack())).rejects.toThrow("Nothing in it can go online. Left out: prod.env. Links and files with passwords or keys don't go online.");
    for (const [i, text] of [`-----BEGIN PRIVATE KEY-----${"A: b   \\n   ".repeat(60_000)}`, `-----BEGIN PRIVATE KEY-----${"a".repeat(31)}!`.repeat(12_000), `"private_key": "${"x ".repeat(400_000)}`, "privateKey".repeat(90_000)].entries()) write(`${i}.txt`, text);
    const start = performance.now();
    expect((await unpackSource(pack())).files.size).toBe(4);
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it("never takes along what only the tools need that were used on it", async () => {
    write("index.html", "<p>");
    write("shop/.git", "gitdir: ../.git/worktrees/shop");
    write("shop/lib/.git/config", "url = https://sam:password@example.com/shop.git");
    write(".svn/entries", "x");
    write(".cursor/mcp.json", '{"headers":{"Authorization":"Bearer swy_1"}}');
    expect([...(await unpackSource(pack())).files.keys()]).toEqual(["index.html"]);
  });

  it("looks inside when the whole folder was packed instead of what is in it", async () => {
    write("shop/index.html", "<p>");
    write("shop/css/a.css", "p{}");
    expect([...(await unpackSource(pack("shop"))).files.keys()].sort()).toEqual(["css/a.css", "index.html"]);
  });

  it("names the scripts that will no longer be executable", async () => {
    write("start.sh", "#!/bin/sh", 0o755);
    write("index.html", "<p>");
    const native = await unpackSource(pack());
    expect(native.files.get("start.sh")?.toString()).toBe("#!/bin/sh");
    // NTFS has no Unix execute bit. Also read an actual POSIX-mode archive on Windows.
    if (process.platform === "win32") {
      const posix = tarOf([{ path: "start.sh", content: "#!/bin/sh", mode: 0o755 }, { path: "index.html", content: "<p>" }]);
      expect((await unpackSource(posix)).scripts).toEqual(["start.sh"]);
    } else expect(native.scripts).toEqual(["start.sh"]);
  });

  it.each([
    ["nothing at all", Buffer.alloc(0)],
    ["something else", Buffer.from("<html>Sign in</html>".repeat(100))],
    ["an empty archive", Buffer.alloc(1024)],
  ])("refuses %s with a sentence", async (_, body) => {
    await expect(unpackSource(body)).rejects.toBeInstanceOf(Refusal);
  });

  it("refuses an archive that broke off, reaches outside, or explodes", async () => {
    write("index.html", "<p>".repeat(100_000));
    const whole = pack();
    // Windows bsdtar pads compressed output. Cut into the gzip data, beyond the header and before the padding.
    const partial = whole.subarray(0, process.platform === "win32" ? 40 : whole.length - 200);
    await expect(unpackSource(partial)).rejects.toMatchObject({ message: expect.stringMatching(/incomplete/) });
    const outside = process.platform === "win32" ? tarOf([{ path: "../../etc/index.html", content: "<p>" }])
      : execFileSync("tar", ["-C", folder, "-cf", "-", "--transform=s,^,../../etc/,", "index.html"], { maxBuffer: 1e9 });
    await expect(unpackSource(outside)).rejects.toMatchObject({ message: expect.stringMatching(/outside/) });
    await expect(unpackSource(gzipSync(Buffer.alloc(260 * 1024 * 1024)))).rejects.toMatchObject({ message: expect.stringMatching(/MB/) });
  }, 30_000);

  it("has the same stamp for the same files, however they were packed", async () => {
    write("a.txt", "1");
    write("b.txt", "2");
    const { stamp } = await unpackSource(pack("a.txt", "b.txt"));
    expect((await unpackSource(pack("b.txt", "a.txt"))).stamp).toBe(stamp);
    write("b.txt", "3");
    expect((await unpackSource(pack())).stamp).not.toBe(stamp);
  });
});

describe("how it is built", () => {
  const files = (all: Record<string, string>) => new Map(Object.entries(all).map(([name, text]) => [name, Buffer.from(text)]));

  it("goes by what is there", () => {
    expect(buildOf(files({ Dockerfile: "FROM node\nEXPOSE 8080", "index.html": "" }))).toMatchObject({ build: { buildType: "dockerfile" }, port: 8080 });
    expect(buildOf(files({ "index.html": "", "css/a.css": "" }))).toMatchObject({ build: { buildType: "static" }, port: 80 });
    // Nothing in there starts, so the page is all there is.
    expect(buildOf(files({ "package.json": "{}", "index.html": "" }))).toMatchObject({ build: { buildType: "static" }, port: 80 });
    expect(buildOf(files({ "package.json": '{"scripts":{"start":"node server.js"}}', "index.html": "" }))).toMatchObject({
      build: { buildType: "dockerfile" }, words: "as a Node program", recipe: expect.stringContaining("node server.js"),
    });
    expect(buildOf(files({ "go.mod": "", "index.html": "" }))).toMatchObject({ build: { buildType: "nixpacks" } });
    expect(buildOf(files({ "package.json": "{}", "bun.lock": "" }))).toMatchObject({ build: { buildType: "nixpacks" } });
    expect(buildOf(files({ "main.py": "" })).port).toBeUndefined();
  });

  it("says what is missing when there is nothing to start", () => {
    expect(() => buildOf(files({ "docs/a.md": "", "src/main.py": "" }))).toThrow(/Dockerfile/);
    expect(() => buildOf(files({ "package.json": '{"name":"shop"}' }))).toThrow(/start script/);
  });
});

describe("the zip for Dokploy", () => {
  it("can be opened by other programs, with every byte the same", async () => {
    const big = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 31) % 251));
    const zip = await zipOf(new Map([["index.html", Buffer.from("<p>é</p>")], ["a/größe.bin", big], ["empty", Buffer.alloc(0)]]));
    writeFileSync(path.join(folder, "a.zip"), zip);
    const script = "import sys,zipfile,hashlib,json\nz=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None\nprint(json.dumps({n:hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist()}))";
    const seen = JSON.parse(execFileSync("python3", ["-I", "-c", script, path.join(folder, "a.zip")]).toString());
    const { createHash } = await import("node:crypto");
    expect(Object.keys(seen)).toEqual(["index.html", "a/größe.bin", "empty"]);
    expect(seen["a/größe.bin"]).toBe(createHash("sha256").update(big).digest("hex"));
  });
});
