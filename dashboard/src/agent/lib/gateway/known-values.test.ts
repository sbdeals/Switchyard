import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const state = vi.hoisted(() => ({ services: [] as object[], containers: {} as Record<string, string[]> }));
vi.mock("./workspace", () => ({ systemWorkspace: async () => ({ services: state.services }) }));
vi.mock("../watch/docker", () => ({
  within: (work: Promise<unknown>) => work,
  docker: { getContainer: (id: string) => ({ inspect: async () => { if (!state.containers[id]) throw new Error("no such container"); return { Id: id, Config: { Env: state.containers[id] } }; } }) },
}));

import { all, closeDb } from "../core/db";
import { putSecret } from "../core/vault";
import { rememberFilledInVariables } from "../deployment-log-secrets";
import type { Service } from "../dokploy";
import { learnContainer } from "./known-values";
import { quoted, quotedLog, quotedOutput, safeForAssistant } from "./redact";
import { rememberSaved, rememberTyped } from "./typed";

const app = (name: string, record: object = {}, service: object = {}) => {
  const one = { kind: "application", id: name, name, appName: `${name}-x1y2`, projectId: "home", projectName: "Home", environmentId: "e1", environmentName: "production", dockerImage: "nginx:1", domains: [{ host: `${name}.localhost` }], mounts: [], ...service };
  return rememberFilledInVariables(one as unknown as Service, record);
};
const NAME = "Plum-Cake-7741-tray";
const log = (text: string) => safeForAssistant(quotedLog("the log of shop", text));
/** Only what stands between the marks. */
const inLog = async (text: string) => /">\n([\s\S]*?)\n<\/quoted>/.exec(await log(text))![1];

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_SESSION_SECRET", "test-secret");
  state.services = [];
  state.containers = {};
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("what the owner typed on a card for secrets", () => {
  beforeEach(() => {
    state.services = [app("shop", { env: `MAIL_LOGIN=${NAME}\nSHOP_PASSWORD=82731950\nPIN_OF_THE_DOOR=abc12` })];
    rememberTyped("shop", ["MAIL_LOGIN", "SHOP_PASSWORD", "PIN_OF_THE_DOOR"], "secret");
  });

  it("is nowhere in what an AI reads, whatever its name, length and digits", async () => {
    const line = `setting MAIL_LOGIN is ${NAME}, login ${NAME}/82731950, door abc12`;
    const covered = "setting MAIL_LOGIN is ***, login ***/***, door ***";
    expect(await inLog(line)).toBe(covered);
    expect(await safeForAssistant(line)).toBe(covered);
    expect(await safeForAssistant(quotedOutput("what the command printed", line))).toContain(`\n${covered}\n`);
    expect(await safeForAssistant(quoted("the page of shop", line))).toContain(`\n${covered}\n`);
  });

  it("is remembered by its name, never by its value", () => {
    const notebook = JSON.stringify(all("SELECT * FROM settings"));
    expect(notebook).toContain("MAIL_LOGIN");
    expect(notebook).not.toMatch(/Plum|82731950|abc12/);
  });

  it("stays a secret after the owner changed it in the Variables tab, and in a copy of the app", async () => {
    rememberSaved("shop", "MAIL_LOGIN=sourdough", `MAIL_LOGIN=${NAME}`);
    state.services = [app("shop", { env: "MAIL_LOGIN=sourdough" }), app("shop-copy", { env: "MAIL_LOGIN=focaccia" })];
    expect(await inLog("sourdough or focaccia, or MAIL_LOGIN=what-it-was-before")).toBe("*** or ***, or MAIL_LOGIN=***");
  });

  it("is covered while a container still runs with it, although the app has another one by now", async () => {
    state.services = [app("shop", { env: "MAIL_LOGIN=focaccia" })];
    state.containers.old = ["PATH=/usr/bin", `MAIL_LOGIN=${NAME}`, "ANOTHER=7x2k9q4m"];
    expect(await inLog(`hello ${NAME}, hello 7x2k9q4m`)).toContain(NAME);
    await learnContainer("old", "shop");
    expect(await inLog(`hello ${NAME}, hello 7x2k9q4m from /usr/bin`)).toBe("hello ***, hello *** from /usr/bin");
    await expect(learnContainer("gone", "shop")).resolves.toBeUndefined();
    await expect(learnContainer(null, "shop")).resolves.toBeUndefined();
  });
});

it("covers what the owner wrote in the Variables tab: only what they changed, and never a name's value in the notebook", async () => {
  const before = "GREETING=Hello dear guests\nMAIL_FROM=Bakery <info@example.com>";
  const now = `${before.replace("dear", "sweet")}\nNOTE=We close at noon`;
  state.services = [app("shop", { env: now })];
  rememberSaved("shop", now, before);
  expect(await inLog("Hello sweet guests, We close at noon, from Bakery <info@example.com>")).toBe("***, ***, from Bakery <info@example.com>");
  expect(JSON.stringify(all("SELECT * FROM settings"))).not.toMatch(/guests|noon/);
});

it("leaves an app's own address and what an address leads to readable, although the owner wrote them in a variable", async () => {
  vi.stubEnv("SWITCHYARD_APPS_PORT", "8088");
  const env = "BASE_URL=http://shop.localhost:8088/\nORIGIN=http://shop.localhost:8088\nPUBLIC=https://shop.localhost\nBRAIN=http://brain:11434";
  state.services = [app("shop", { env })];
  rememberSaved("shop", env);
  const line = "- shop: running, http://shop.localhost:8088, asked brain:11434, moved to https://shop.localhost/cakes";
  expect(await safeForAssistant(line)).toBe(line);
  expect(await inLog(`${line}\nBASE_URL=http://shop.localhost:8088/`)).toBe(`${line}\nBASE_URL=***`);
});

it("covers what nobody told it about, unless it is plainly harmless", async () => {
  state.services = [app("shop", { env: "SMTP_PW=tray-of-buns\nDOOR_CODE=48151623\nMAIL_PIN=2718\nNODE_ENV=production\nPORT=3000\nMAIL_HOST=mail.example.com" }, { environmentId: "e1" })];
  expect(await inLog("starting mailer user=info@example.test pw=tray-of-buns\ndoor code is 48151623\npin 2718\nproduction on port 3000 at mail.example.com\nPOST /cakes 201 in 2718 µs"))
    .toBe("starting mailer user=info@example.test pw=***\ndoor code is ***\npin ***\nproduction on port 3000 at mail.example.com\nPOST /cakes 201 in *** µs");
});

it("knows the settings of the project, of a database, of a compose file and of the files that an app gets", async () => {
  state.services = [
    app("shop", { env: "", environment: { env: "SHARED=blueberry-9", project: { env: "FOR_ALL=raspberry-8" } }, buildSecrets: "NPM_KEY=cranberry-7", mounts: [
      { mountPath: "/etc/shop.ini", content: "[mail]\npassword = strawberry-6\nhost = mail.example.com" }, { mountPath: "/usr/share/nginx/html/index.html", content: "<p>password: everybody-may-read</p>" }], command: "shop --admin-password elderberry-5" }),
    app("orders", { databasePassword: "bun42", databaseUser: "orders" }, { kind: "database", domains: undefined }),
    app("films", {}, { kind: "compose", composeFile: "services:\n  films:\n    image: films:1\n    environment:\n      FILMS_LOGIN: gooseberry-4\n      MODE: production\n    command: films --token huckleberry-3" }),
  ];
  expect(await inLog("blueberry-9 raspberry-8 cranberry-7 strawberry-6 elderberry-5 bun42 gooseberry-4 huckleberry-3")).toBe(Array(8).fill("***").join(" "));
  expect(await inLog("orders films shop mail.example.com production, password for everybody-may-read")).toBe("orders films shop mail.example.com production, password for everybody-may-read");
});

it("covers a password that the app made up itself, and says where the owner finds it", async () => {
  const text = await log("User 'admin' initialized with randomly generated password: Sl_xsaTr4AXluaK5\nListening on 0.0.0.0:8080");
  expect(text).toContain("generated password: ***\nListening on 0.0.0.0:8080\n</quoted>");
  expect(text).toContain("The owner can read it in the log on the app's page.)");
  expect(await log("Listening on 0.0.0.0:8080")).not.toContain("***");
  // The words of Switchyard itself are not a log.
  expect(await safeForAssistant("Its password: changed. The setup code is on the card.")).toBe("Its password: changed. The setup code is on the card.");
});

it("covers the keys that Switchyard keeps, and a private key in whatever text", async () => {
  putSecret("a key", "cinnamon-and-sugar-2026");
  const key = (kind: string) => `-----BEGIN ${kind}PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\nMIIEvQIBADANBgkq\n-----END ${kind}PRIVATE KEY-----`;
  for (const text of [quoted("a file", `a\n${key("RSA ")}\nb`), quotedLog("a log", `a\n${key("")}\nb`), quotedOutput("a command", `a\n${key("OPENSSH ")}\nb`)]) expect(await safeForAssistant(text)).toContain("\na\n***\nb\n");
  expect(await safeForAssistant("it is cinnamon-and-sugar-2026")).toBe("it is ***");
});
