import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { redactDeploymentLog } from "../deployment-log-redaction";
import { environmentEntries } from "../log-secret-policy";
import { coverVariables, howToCover, secretsIn, type Variable } from "./cover";
import { coverSpoken } from "./spoken";

/** What fifteen usual apps print when they start, word for word, and the settings that they were started with. */
const APPS = JSON.parse(readFileSync(new URL("./real-logs.json", import.meta.url), "utf8")) as Record<string, { env: string[]; log: string[] }>;
/** The way a log takes to an AI. */
const read = (log: string, variables: Variable[], told: string[] = []) => {
  const cover = coverVariables(variables, new Set(told));
  return coverSpoken(redactDeploymentLog(log, (text) => cover(String(text), "program")));
};
const settings = (app: string, origin?: Variable["origin"]) => environmentEntries(APPS[app].env).map(([name, value]): Variable => ({ name, value, origin }));

describe("the logs of usual apps", () => {
  /** All that changes in them, and nothing of it is missed. */
  const COVERED: Record<string, [string, string][]> = {
    postgres: [["password 'Plum-Cake-7741-tray'; alter role nobody password 'Plum-Cake-7741-tray'", "password '***'; alter role nobody password '***'"]],
    nginx: [["/login?token=abc123def HTTP/1.1\", host", "/login?token=*** HTTP/1.1\", host"], ["/login?token=abc123def HTTP/1.1\" 404", "/login?token=*** HTTP/1.1\" 404"]],
    filebrowser: [["password: Sl_xsaTr4AXluaK5", "password: ***"]],
  };
  it.each(Object.keys(APPS))("stay as they are, except for the passwords in them: %s", (app) => {
    const log = APPS[app].log.join("\n");
    const expected = (COVERED[app] ?? []).reduce((text, [was, now]) => text.replace(was, now), log);
    expect(read(log, settings(app), [app])).toBe(expected);
  });

  it.each(Object.keys(APPS))("can still be read when every single setting was typed on a card for secrets: %s", (app) => {
    const { log } = APPS[app];
    const lines = read(log.join("\n"), settings(app, "secret"), [app]).split("\n");
    expect(lines).toHaveLength(log.length);
    const gone = lines.map((line, i) => 1 - line.replaceAll("***", "").length / log[i].length);
    expect(gone.filter((part) => part > 0.5)).toEqual([]);
    expect(gone.filter((part) => part > 0).length).toBeLessThanOrEqual(log.length / 2);
  });

  /** The passwords and keys among those settings. None of the names below was chosen by us: catalogs and guides are full of them. */
  const SECRET = /PASSW(?:OR)?D|(?:DOOR|PUSH)_CODE|SECRET_KEY|_PIN|_PSK|_TOKEN/;
  it("never show a password, in whatever way an app prints it", () => {
    let count = 0;
    for (const app of Object.keys(APPS)) {
      const variables = settings(app).filter(({ name }) => SECRET.test(name));
      for (const { name, value } of variables) {
        count++;
        const ways = [
          `${name}=${value}`, `setting ${name} is ${value}`, `"${name}":"${value}"`, `starting mailer user=info@example.test pw=${value}`, `(${value})`, `it is ${value}.`, `x:${value}@y`,
          JSON.stringify({ all: `a\n${value}\nb` }), encodeURIComponent(`x=${value}&y`), `\u001b[32m${value}\u001b[0m`, value,
        ];
        const shown = read([...APPS[app].log, ...ways].join("\n"), settings(app), [app]);
        expect(shown, name).not.toContain(value);
      }
    }
    expect(count).toBeGreaterThan(10);
  });
});

describe("a value that was typed on a card, or that the owner wrote", () => {
  it.each([
    ["MAIL_LOGIN", "Plum-Cake-7741-tray", "setting MAIL_LOGIN is Plum-Cake-7741-tray", "setting MAIL_LOGIN is ***"],
    ["SHOP_PASSWORD", "82731950", "using 82731950 for shop", "using *** for shop"],
    ["SHOP_PASSWORD", "abc12", "login abc12 failed, xabc123 did not", "login *** failed, xabc123 did not"],
    ["ADMIN_PIN", "2718", "pin 2718, 127180 bytes in 0.2718 s at 12:27:18", "pin ***, 127180 bytes in 0.2718 s at 12:27:18"],
    ["ANYTHING", "sourdough", "Sourdough and sourdoughs and sourdough", "Sourdough and sourdoughs and ***"],
    ["ANYTHING", "bread and butter", "got \"bread and butter\"", "got \"***\""],
    ["ANYTHING", "a", "a=1 ANYTHING=a, ANYTHING is a cat", "a=1 ANYTHING=***, ANYTHING is *** cat"],
    ["LOGIN", "admin", "admin signed in, password admin", "admin signed in, password ***"],
    ["LOGIN", "true", "ready=true LOGIN=true login: true", "ready=true LOGIN=*** login: ***"],
    ["SHOP_ACCESS", "other", "Only other apps can reach it. SHOP_ACCESS=other", "Only other apps can reach it. SHOP_ACCESS=***"],
    ["LOGIN", "shop", "shop is up. LOGIN=shop password \"shop\"", "shop is up. LOGIN=*** password \"***\""],
    ["PASS_LIST", "anna:buns,ben:roll-9", "anna has buns, ben has roll-9", "anna has ***, ben has ***"],
    ["MAIL_LOGIN", "anna:4711", "anna signed in with 4711", "anna signed in with ***"],
    ["SETTINGS", '{"host":"mail.test","code":"tray-9"}', "mail.test took tray-9", "mail.test took ***"],
    ["CONNECTION_STRING", "Server=db;Password=Rye 88!;Port=1", "db said Rye 88! is wrong", "db said *** is wrong"],
    ["DB", "postgres://shop:p%40ss-word@db/shop", "shop at db with p@ss-word or p%40ss-word", "shop at db with *** or ***"],
  ])("is never shown: %s=%s", (name, value, line, shown) => {
    expect(read(line, [{ name, value, origin: "secret" }], ["shop"])).toBe(shown);
  });

  it.each([
    ['{"gate":"p\\u0026s!1"}', '{"gate":"***"}'], ['"GATE":"p\\u0026s!1"', '"GATE":"***"'], ["GATE=p\\u0026s!1", "GATE=***"], ["GET /?gate=p%26s%211 200", "GET /?gate=*** 200"], ["<b>p&amp;s!1</b>", "<b>***</b>"], ["xp&s!1 p&s!12", "xp&s!1 p&s!12"],
    ["Br\\u00f6tchen, Br%C3%B6tchen, Br&ouml;tchen, Brötchenduft", "***, ***, ***, Brötchenduft"], ["the code is p%26s%211", "the code is ***"], ["pin a%23b, a%23b", "pin ***, a%23b"],
  ])("isn't shown in the spelling of JSON, of an address or of a page, however short it is: %s", (line, shown) => {
    expect(read(line, [["GATE", "p&s!1"], ["OVEN", "Brötchen"], ["PIN", "a#b"]].map(([name, value]) => ({ name, value, origin: "secret" })))).toBe(shown);
  });

  it("isn't shown either when the owner typed it as a variable, but a switch or a port stays readable", () => {
    const typed = (name: string, value: string): Variable => ({ name, value, origin: "typed" });
    expect(read("greeting: Hello dear guests", [typed("GREETING", "Hello dear guests")])).toBe("greeting: ***");
    expect(read("port 3000, PORT=3000, GET / 200 in 3000 ms", [typed("PORT", "3000")])).toBe("port 3000, PORT=***, GET / 200 in 3000 ms");
    expect(read("debug on, DEBUG=true", [typed("DEBUG", "true")])).toBe("debug on, DEBUG=***");
    expect(read("a = ${{shop.URL}}", [typed("URL", "${{shop.URL}}")])).toBe("a = ${{shop.URL}}");
  });

  it.each([
    ["IMAGE", "postgres:16-alpine", "postgres 16-alpine is ready"], ["VOLUME", "data:/var/lib/shop", "/var/lib/shop is empty"], ["CACHE", "redis://cache:6379/0", "connected to cache:6379/0"], ["AT", "every:30m", "again in 30m"],
  ])("doesn't take a harmless piece of it for somebody's password: %s=%s", (name, value, line) => {
    expect(read(`${line}, ${name}=${value}`, [{ name, value, origin: "typed" }])).toBe(`${line}, ${name}=***`);
  });

  it("is a link to another variable only when there is one with that name: a password can begin with a dollar sign, too", () => {
    const variables = ([["A", "$UMMER2024"], ["B", "${abc}"], ["C", "$(rye and honey"], ["D", "$BASE_URL"], ["E", "${BASE_URL}"], ["F", "${{shop.BASE_URL}}"], ["DB_PASSWORD", "$ECRET_123"]] as const)
      .map(([name, value]): Variable => ({ name, value, origin: name === "DB_PASSWORD" ? undefined : "typed" }));
    const line = "one $UMMER2024 two ${abc} three $(rye and honey four $BASE_URL five ${BASE_URL} six ${{shop.BASE_URL}} seven $ECRET_123";
    expect(read(line, [...variables, { name: "BASE_URL", value: "https://shop.example.com" }])).toBe("one *** two *** three *** four $BASE_URL five ${BASE_URL} six ${{shop.BASE_URL}} seven ***");
  });

  it("leaves a mark in an address, so that nobody goes looking for the user and the password that aren't there", () => {
    const address = "postgres://shop:hugo-and-anna@db:5432/shop";
    for (const line of [`DATABASE_URL=${address}`, `can't reach ${address}`]) {
      const marked = line.replace("shop:hugo-and-anna@", "***@");
      expect(read(line, [])).toBe(marked);
      expect(read(line, [{ name: "DATABASE_URL", value: address }])).toBe(marked);
      expect(coverVariables([], new Set())(line, "document")).toBe(marked);
      for (const origin of ["typed", "secret"] as const) expect(read(`${line} or postgres://db:5432/shop`, [{ name: "DATABASE_URL", value: address, origin }])).toBe(`${line.replace(address, "***")} or ***`);
    }
  });

  it("isn't shown in pieces, although a shorter one is part of it", () => {
    expect(read("one Plum-Cake-7741-tray two Plum", [{ name: "A", value: "Plum", origin: "secret" }, { name: "B", value: "Plum-Cake-7741-tray", origin: "secret" }])).toBe("one *** two ***");
  });

  it("isn't shown in part, if it was made at random: a command can cut a line, and ps does it by itself", () => {
    const variables: Variable[] = [{ name: "DATABASE_URL", value: "postgresql://app:ad6WZEwtk6ZTYL4BWLgSNszq9Xy2@db:5432/app" }, { name: "TAG", value: "postgres16alpine3x" }, { name: "SETTINGS", value: "Server=db;Password=x7k2m9qfhj4;Port=1", origin: "secret" }];
    expect(read("postgresql://app:ad6WZEwtk6ZTYL4BWL", variables)).toBe("postgresql://app:***");
    expect(read("7 node mailer --id ad6WZEwtk6ZT\nit ends in WLgSNszq9Xy2, and that one in k2m9qfhj4", variables)).toBe("7 node mailer --id ***\nit ends in ***, and that one in k2m9qfhj4");
    const harmless = "postgres is ready, the Password for the Server is wrong, alpine3, key ad6W";
    expect(read(harmless, variables)).toBe(harmless);
  });

  // An assistant can send any text and read what becomes of it. A yes to a right beginning would lead it to the end, sign by sign.
  it.each(["Plum…", "Plum-Cake-7741-t…", "…lum-Cake-7741-tray", "4815… 481516…", "sourdough2024", "3f9c1e7a2b6"])("isn't given away by a guess that is right so far: %s", (guess) => {
    const variables = ["Plum-Cake-7741-tray", "48151623", "sourdough2024x1y", "3f9c1e7a2b6d4c8f0a5e9b3d7c1f6a2e"].map((value, i): Variable => ({ name: `KEY_${i}`, value, origin: "secret" }));
    expect(read(`There is no app called "${guess}".`, variables)).toBe(`There is no app called "${guess}".`);
  });

  it("isn't shown although it was changed since, where the app names it", () => {
    expect(read("using MAIL_LOGIN=old-and-gone now", [{ name: "MAIL_LOGIN", value: "Plum-Cake-7741-tray", origin: "secret" }])).toBe("using MAIL_LOGIN=*** now");
  });

  it.each([
    "DB_PASSWORD: Required", "DB_PASSWORD is required", "DB_PASSWORD is not set", "MAIL_PIN=undefined", "DB_PASSWORD: undefined", "DB_PASSWORD: unbound variable", "DB_PASSWORD: parameter not set", "DB_PASSWORD is missing a value",
    "DB_PASSWORD: must be at least 32 characters", "DB_PASSWORD: Invalid input: expected string, received undefined", "{ DB_PASSWORD: [ 'Required' ] }", 'DB_PASSWORD: ["Required"]', "DB_PASSWORD: (unset)", "MAIL_PIN=${MAIL_PIN}",
    "Gave shop its DB_PASSWORD: it opens at shop.localhost",
  ])("doesn't take away what is wrong with it: %s", (line) => {
    expect(read(line, ["DB_PASSWORD", "MAIL_PIN"].map((name) => ({ name, value: "Plum-Cake-7741-tray", origin: "secret" })))).toBe(line);
  });

  it("is covered where it is such a word itself, or only begins with one", () => {
    const now = (value: string): Variable[] => [{ name: "DB_PASSWORD", value, origin: "secret" }];
    expect(read("DB_PASSWORD=missing", now("missing"))).toBe("DB_PASSWORD=***");
    expect(read("DB_PASSWORD=not-the-new-one, DB_PASSWORD: required7, DB_PASSWORD=${OTHER:-hugo1}", now("Plum-Cake-7741-tray"))).not.toMatch(/new|required|hugo/);
  });
});

describe("any other variable", () => {
  it.each([
    "SMTP_PW=tray", "DOOR_CODE=48151623", "WIFI_PSK=bread4all", "TWILIO_SID=ACplum9tray", "STRIPE_SK=plumtray", "PASSWORT=sourdough", "MASTERPASS=sourdough", "DFLY_requirepass=sourdough", "INITIAL_ADMIN_PW=hugo1",
    "IMAP_LOGIN=plumcake", "ADMIN_PIN=2718", "UNLOCK_CODE=7741", "LICENSE=ABCD-EFGH", "BASICAUTH_USERS=anna:hugo1", "SEED_PHRASE=apple tree river", "DOOR_PASSWORD=48151623", "ADMIN_PASSWORD=hugo1", "ANYTHING=x7k2m9qf",
    "CONNECTION_STRING=Server=db;Password=hugo1", "HOOK=https://hooks.example.com/services/T0AB/B0CD/x7k2m9qfx7k2m9qf", "SMTP_URL=smtp://info:hugo1@mail.test", "MOTTO=fresh every morning",
  ])("is covered, whatever its name: %s", (line) => {
    const name = line.slice(0, line.indexOf("=")), value = line.slice(name.length + 1);
    const shown = read(`now ${value} is it`, [{ name, value }]);
    expect(shown).not.toBe(`now ${value} is it`);
    expect(shown).not.toMatch(/hugo1|x7k2m9qf|river|sourdough|\d{4}|tray|bread|EFGH|morning/);
  });

  it.each([
    "NODE_ENV=production", "PORT=3000", "TZ=Europe/Berlin", "LANG=de_DE.UTF-8", "DEBUG=false", "LOG_LEVEL=info", "WORKERS=4", "MAX_UPLOAD=20MB", "TIMEOUT_MS=30000", "PUBLIC_URL=https://shop.example.com/start",
    "DB_HOST=orders-db:5432", "DB_USER=bakery", "DB_NAME=orders", "MAIL_FROM=Bakery <info@example.com>", "DATA_DIR=/var/lib/shop", "NODE_VERSION=24.24.0", "REDIS_URL=redis://cache:6379/0", "TOKEN_TTL=3600", "MAX_TOKENS=4096",
    "PASSWORD_MIN_LENGTH=12", "SMTP_SECURE=true", "THEME=ocean", "CRON=0 3 * * *", "AUTH_USER=anna", "REQUIRE_LOGIN=true", "DOMAIN=example.com", "ALLOWED_HOSTS=example.com,www.example.com",
  ])("is left alone when anybody may know it: %s", (line) => {
    const name = line.slice(0, line.indexOf("=")), value = line.slice(name.length + 1);
    expect(howToCover({ name, value }, new Set())).toBeNull();
  });

  it("is covered when a password is the same word as a harmless setting, but only where it is said to be one", () => {
    const variables = [{ name: "DB_USER", value: "bakery" }, { name: "DB_PASSWORD", value: "bakery" }];
    expect(read("connected as bakery to bakery, password: bakery, DB_PASSWORD=bakery", variables)).toBe("connected as bakery to bakery, password: ***, DB_PASSWORD=***");
  });
});

describe("a document, which an assistant changes and writes back", () => {
  it("only loses what surely is a password", () => {
    const cover = coverVariables([
      { name: "MAIL_LOGIN", value: "Plum-Cake-7741-tray", origin: "secret" }, { name: "PIN", value: "2718", origin: "secret" }, { name: "OVEN", value: "sourdough", origin: "secret" }, { name: "GATE", value: "abc12", origin: "secret" },
      { name: "MOTTO", value: "fresh every morning", origin: "typed" }, { name: "PORT", value: "3000", origin: "typed" },
    ], new Set());
    const page = "<h1>fresh every morning</h1> sourdough since 2718, PORT=3000";
    expect(cover(page, "document")).toBe(page);
    expect(cover("Plum-Cake-7741-tray, abc12, the pin is 2718, password: sourdough, OVEN=sourdough", "document")).toBe("***, ***, the pin is ***, password: ***, OVEN=***");
  });
});

describe("files with settings, compose files and commands", () => {
  const found = (text: string) => [...new Set([...secretsIn(text)].map(({ value }) => value))].sort();
  it.each<[string, string, string[]]>([
    ["a file with settings", "[server]\nport = 8080\nadmin_password = Rye-and-Honey\n# password = none\ntoken: \"tray-9\"", ["Rye-and-Honey", "tray-9"]],
    ["a compose file", "services:\n  web:\n    image: ghcr.io/a/b@sha256:0a1b2c3d4e5f60718293a4b5c6d7e8f9\n    command: redis-server --requirepass bun-7 --port 6379\n    environment:\n      - DB_PASSWORD=${DB_PASSWORD}\n      - SECRET=plum\n      - MODE=production", ["bun-7", "plum"]],
    ["a list below its name", "users:\n  - anna\npasswords:\n  - tray-1\n  - tray-2\nother:\n  - bread", ["tray-1", "tray-2"]],
    ["what looks made up", "id: web\nx: 4f9a1c27be80d35516\nwords: ClusterRoleBinding", ["4f9a1c27be80d35516"]],
  ])("give away what is secret in them: %s", (_, text, secrets) => {
    expect(found(text)).toEqual(secrets);
  });
});

it("is quick, also with hundreds of variables and with a program that prints itself in one line", { timeout: 30_000 }, () => {
  const many = Array.from({ length: 1_000 }, (_, i): Variable => ({ name: `NAME_${i}`, value: `value number ${i} of them`, origin: i % 2 ? "typed" : undefined }));
  const texts = ["x=function(){return y};".repeat(4_000), "number… of them ".repeat(2_000), "value number 7 of them ".repeat(2_000), "value%20number\\\\".repeat(2_000), "password ".repeat(10_000), "password: \"".repeat(8_000), "a".repeat(100_000), " ".repeat(100_000), "aB1".repeat(30_000), "NAME_1=".repeat(14_000), "secret_".repeat(14_000), "-".repeat(100_000)];
  // Computing time, not the clock: other programs may keep this computer busy.
  const start = process.cpuUsage();
  for (const text of texts) read(text, many);
  const { user, system } = process.cpuUsage(start);
  expect((user + system) / 1_000).toBeLessThan(6_000);
});
