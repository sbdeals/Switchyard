import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lab = vi.hoisted(() => ({ channels: [] as object[], sent: [] as { url: string; headers: Record<string, string>; body: Record<string, unknown> }[], status: 200, dokploy: true, apps: true, silent: "" }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => { throw new Error("nobody is here"); } }));
vi.mock("../docker", () => ({}));
vi.mock("../builder-selection-store", () => ({ readBuilderSelection: async () => undefined }));
vi.mock("../assistant/engine", () => ({ report: async () => null }));
const shop = vi.hoisted(() => ({ kind: "application", id: "shop", name: "shop", appName: "shop-x1", env: "DOOR=Plum-Cake-7741-tray" }));
vi.mock("../gateway/workspace", () => ({ systemWorkspace: async () => {
  if (!lab.apps) throw new Error("fetch failed");
  return { services: [shop] };
} }));
vi.hoisted(() => { process.env.DOKPLOY_EMAIL = "owner@example.test"; process.env.DOKPLOY_PASSWORD = "a-password-for-tests"; });

import { listActivity } from "../core/activity";
import { one, run } from "../core/db";
import { withSystemSession } from "../dokploy";
import { closeIncident, ignoreIncident, openIncident } from "./incidents";
import { sendTest, startNotices, whereNewsGo } from "./notify";

const hook = { notificationId: "n1", name: "Family chat", custom: { endpoint: "https://hooks.example.test/very-secret-part", headers: null } };
const trouble = (detail = "It stopped by itself 3 times in 5 minutes.") =>
  openIncident({ kind: "crash", fingerprint: "crash:shop", title: "“shop” keeps stopping", detail, target: { kind: "application", id: "shop", name: "shop" } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const said = () => lab.sent.map(({ body }) => body.text);
const notes = () => listActivity().filter(({ action }) => action === "watch.notice").map(({ title, detail, result }) => ({ title, detail, result }));
const start = () => {
  (globalThis as { __switchyardLive?: Set<unknown> }).__switchyardLive?.clear();
  startNotices();
};

beforeEach(() => {
  for (const table of ["incidents", "activity", "settings"]) run(`DELETE FROM ${table}`);
  Object.assign(lab, { channels: [hook], sent: [], status: 200, dokploy: true, apps: true, silent: "" });
  vi.stubGlobal("fetch", async (address: string | URL, init: RequestInit = {}) => {
    const url = String(address);
    if (url.endsWith("/api/auth/sign-in/email")) return new Response("{}", { headers: { "set-cookie": "dokploy=x; Path=/" } });
    if (url.includes("/api/notification.all")) return lab.dokploy ? Response.json(lab.channels) : new Response("{}", { status: 502 });
    if (lab.silent && url.includes(lab.silent)) return new Promise((_, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
    if (!lab.status) throw new TypeError("fetch failed");
    lab.sent.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(String(init.body)) });
    return new Response("no such hook", { status: lab.status });
  });
  start();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("sends an incident once, however often its words change, and that it is over", async () => {
  await trouble();
  await trouble("It stopped by itself 4 times in 5 minutes.");
  closeIncident("crash:shop", "“shop” stays on again");
  await settle();
  expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 3 times in 5 minutes.", "Switchyard: Over: “shop” keeps stopping"]);
  expect(notes()).toEqual([
    { title: "Told you through “Family chat”", detail: "Over: “shop” keeps stopping", result: "done" },
    { title: "Told you through “Family chat”", detail: "“shop” keeps stopping", result: "done" },
  ]);
});

it("keeps passwords out of what it sends, because it goes through the servers of somebody else", async () => {
  await trouble("It can't be started: exec shop --key Plum-Cake-7741-tray: too many arguments.");
  await settle();
  expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It can't be started: exec shop --key ***: too many arguments."]);
});

it("claims nothing when there is no channel", async () => {
  lab.channels = [];
  await trouble();
  closeIncident("crash:shop");
  await settle();
  expect(lab.sent).toEqual([]);
  expect(notes()).toEqual([]);
});

describe("for the settings", () => {
  const mail = { notificationId: "n2", name: "Office mail", notificationType: "email" };
  const mine = <T,>(work: () => Promise<T>) => withSystemSession(work);

  it("tells where a message would go, and which channels can't be used", async () => {
    lab.channels = [mail, hook];
    expect(await mine(whereNewsGo)).toEqual({ names: ["Family chat"], others: ["Office mail"], off: false, page: expect.stringMatching(/^http.*[^/]\/settings\/notifications$/) });
    lab.channels = [];
    expect(await mine(whereNewsGo)).toMatchObject({ names: [], others: [] });
    vi.stubEnv("SWITCHYARD_ALERTS", "0");
    expect(await mine(whereNewsGo)).toMatchObject({ off: true });
  });

  it("names only the one that was chosen for it", async () => {
    lab.channels = [hook, { ...hook, notificationId: "n3", name: "Night watch" }];
    vi.stubEnv("SWITCHYARD_ALERT_NOTIFICATION", "night watch");
    expect(await mine(whereNewsGo)).toMatchObject({ names: ["Night watch"] });
  });

  it("sends a test, so that the owner sees it arrive", async () => {
    lab.channels = [mail, hook];
    expect(await mine(sendTest)).toBe("Family chat");
    expect(said()).toEqual([expect.stringMatching(/^Switchyard: This is a test\./)]);
    expect(notes()).toEqual([]);
  });

  it("says in plain words why the test didn't get through, without the secret address", async () => {
    lab.status = 404;
    await expect(mine(sendTest)).rejects.toThrow(/^The channel answered with an error \(404\)\. You can test it in Dokploy, under Settings and Notifications\.$/);
    lab.channels = [mail];
    await expect(mine(sendTest)).rejects.toThrow("There is no channel yet.");
  });
});

it("says so when a channel doesn't work, without its secret address", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  lab.status = 404;
  await trouble();
  closeIncident("crash:shop");
  await settle();
  expect(lab.sent).toHaveLength(1);
  expect(notes()).toEqual([{ title: "Couldn't send you a message", detail: "“shop” keeps stopping. The channel answered with an error (404). You can test it in Dokploy, under Settings and Notifications.", result: "failed" }]);
  expect(JSON.stringify([listActivity(), warned.mock.calls])).not.toContain("very-secret-part");
});

describe("while the channel doesn't answer, as without internet", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
    lab.status = 0;
    start();
  });
  afterEach(() => { vi.useRealTimers(); });
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      await settle();
    }
  };
  const failed = (what: string) => ({ title: "Couldn't send you a message", detail: `${what}. The channel didn't answer. Switchyard tries again for an hour. You can test it in Dokploy, under Settings and Notifications.`, result: "failed" });

  it("tries again, and says only once that it doesn't work", async () => {
    await trouble();
    await pass(5);
    expect(notes()).toEqual([failed("“shop” keeps stopping")]);
    lab.status = 503;
    await pass(5);
    expect(notes()).toHaveLength(1);
    start();
    lab.sent = [];
    lab.status = 200;
    await pass(3);
    expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 3 times in 5 minutes."]);
    lab.status = 0;
    closeIncident("crash:shop");
    await pass(5);
    expect(notes()[0]).toEqual(failed("Over: “shop” keeps stopping"));
    lab.status = 200;
    await pass(3);
    expect(said().slice(1)).toEqual(["Switchyard: Over: “shop” keeps stopping"]);
    expect(notes()).toHaveLength(4);
  });

  it("doesn't say that it is over when it has begun again since", async () => {
    lab.status = 200;
    await trouble();
    await pass(1);
    lab.status = 0;
    closeIncident("crash:shop");
    await pass(4);
    lab.status = 200;
    await trouble("It stopped by itself 5 times in an hour.");
    await pass(30);
    expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 3 times in 5 minutes.", "Switchyard: “shop” keeps stopping. It stopped by itself 5 times in an hour."]);
    closeIncident("crash:shop");
    await pass(30);
    expect(said().slice(2)).toEqual(["Switchyard: Over: “shop” keeps stopping"]);
  });

  it("says once that it is over, however often it was in the meantime", async () => {
    lab.status = 200;
    await trouble();
    await pass(1);
    lab.status = 0;
    for (let i = 0; i < 3; i++) {
      closeIncident("crash:shop");
      await pass(1);
      await trouble();
      await pass(1);
    }
    closeIncident("crash:shop");
    await pass(1);
    lab.status = 200;
    await pass(30);
    expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 3 times in 5 minutes.", "Switchyard: Over: “shop” keeps stopping"]);
  });

  it("asks less and less often, because one that is only slow gets it every time", async () => {
    lab.status = 503;
    await trouble();
    await pass(63);
    expect(said()).toHaveLength(7);
    lab.sent = [];
    closeIncident("crash:shop");
    lab.channels = [{ notificationId: "n1", name: "Post", email: { smtpServer: "mail.example.test" } }];
    await trouble();
    await pass(5);
    expect(notes()[0].detail).toBe("“shop” keeps stopping. Switchyard can't use this kind of channel yet. It can use Slack, Discord, Telegram, ntfy, Gotify and others.");
    // Such a channel stays as it is, but the one before it may work again.
    lab.channels.unshift(hook);
    closeIncident("crash:shop");
    await trouble();
    await pass(1);
    lab.status = 200;
    lab.sent = [];
    await pass(3);
    expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 3 times in 5 minutes."]);
  });

  it("gives up after an hour, and doesn't tell what is over by then", async () => {
    await trouble();
    await pass(70);
    lab.status = 200;
    await pass(5);
    closeIncident("crash:shop");
    await pass(5);
    lab.status = 0;
    await trouble();
    await pass(5);
    closeIncident("crash:shop");
    lab.status = 200;
    await pass(5);
    expect(said()).toEqual([]);
  });
});

it("asks the next channel when the first one never answers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new DOMException("too long", "TimeoutError")), ms);
    return stop.signal;
  });
  try {
    lab.silent = "hooks.example.test";
    lab.channels = [hook, { notificationId: "n2", name: "Work", slack: { webhookUrl: "https://slack.example.test/x" } }];
    await trouble();
    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(lab.sent.map(({ url }) => url)).toEqual(["https://slack.example.test/x"]);
    expect(notes().map(({ title }) => title)).toEqual(["Told you through “Work”"]);
  } finally {
    vi.useRealTimers();
  }
});

it("says what is wrong also while nobody can tell which words are passwords", async () => {
  lab.apps = false;
  await trouble("It can't be started: exec shop --key Plum-Cake-7741-tray: too many arguments.");
  await settle();
  expect(said()).toEqual(["Switchyard: “shop” keeps stopping."]);
});

it("writes down at once what it has to tell, because Switchyard itself can end before it has", async () => {
  lab.silent = "hooks.example.test";
  const first = await trouble();
  const second = await openIncident({ kind: "disk", fingerprint: "disk", title: "The disk is almost full", detail: "2 GB are free." });
  await settle();
  expect(JSON.parse(one<{ value: string }>("SELECT value FROM settings WHERE key = 'watch.told'")!.value)).toEqual({ [first.id]: "later", [second.id]: "later" });
});

it("doesn't blame a channel when Dokploy itself can't be asked", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lab.dokploy = false;
  await trouble();
  await settle();
  expect(notes()).toEqual([]);
});

it("tells later what it couldn't tell while Dokploy was away, also after a restart", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
  try {
    lab.dokploy = false;
    await trouble();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(said()).toEqual([]);
    start();
    await trouble("It stopped by itself 9 times in an hour.");
    await settle();
    lab.dokploy = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(said()).toEqual(["Switchyard: “shop” keeps stopping. It stopped by itself 9 times in an hour."]);
    await vi.advanceTimersByTimeAsync(300_000);
    closeIncident("crash:shop");
    await settle();
    expect(said()).toEqual([expect.any(String), "Switchyard: Over: “shop” keeps stopping"]);
  } finally {
    vi.useRealTimers();
  }
});

it("doesn't tell what was over, or known, before Dokploy came back", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
  try {
    lab.dokploy = false;
    await trouble();
    await settle();
    closeIncident("crash:shop");
    const { id } = await openIncident({ kind: "disk", fingerprint: "disk", title: "The disk is almost full", detail: "" });
    await settle();
    ignoreIncident(id);
    lab.dokploy = true;
    await vi.advanceTimersByTimeAsync(180_000);
    await settle();
    expect(said()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the owner alone about what they ignore", async () => {
  const { id } = await trouble();
  await settle();
  ignoreIncident(id);
  ignoreIncident(id, false);
  ignoreIncident(id);
  closeIncident("crash:shop");
  await settle();
  expect(said()).toHaveLength(1);
});

it("doesn't start again with old news after a restart, but tells when it is over", async () => {
  await trouble();
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 5));
  start();
  await trouble("It stopped by itself 9 times in an hour.");
  await settle();
  expect(said()).toHaveLength(1);
  closeIncident("crash:shop");
  await settle();
  expect(said()).toHaveLength(2);
});

it("can be switched off, and can use one certain channel", async () => {
  vi.stubEnv("SWITCHYARD_ALERTS", "off");
  await trouble();
  await settle();
  expect(lab.sent).toEqual([]);
  closeIncident("crash:shop");
  vi.stubEnv("SWITCHYARD_ALERTS", "1");
  vi.stubEnv("SWITCHYARD_ALERT_NOTIFICATION", "Work");
  lab.channels = [hook, { notificationId: "n2", name: "Work", slack: { webhookUrl: "https://slack.example.test/x" } }];
  await trouble();
  await settle();
  expect(lab.sent.map(({ url }) => url)).toEqual(["https://slack.example.test/x"]);
  vi.stubEnv("SWITCHYARD_ALERT_NOTIFICATION", "Wrok");
  closeIncident("crash:shop");
  await trouble();
  await settle();
  expect(notes()[0].detail).toBe("“shop” keeps stopping. Dokploy has no channel with the name in SWITCHYARD_ALERT_NOTIFICATION.");
});

it("knows the channels that are no plain webhook", async () => {
  // They have a title, so the text doesn't have to say who writes.
  const text = "“shop” keeps stopping. It stopped by itself 3 times in 5 minutes.";
  for (const [channel, expected] of [
    [{ gotify: { serverUrl: "https://gotify.example.test/", appToken: "t1", priority: 5 } },
      { url: "https://gotify.example.test/message", headers: { "x-gotify-key": "t1" }, body: { title: "Switchyard", message: text, priority: 5 } }],
    [{ ntfy: { serverUrl: "https://ntfy.example.test", topic: "home", accessToken: "t2", priority: 3 } },
      { url: "https://ntfy.example.test", headers: { authorization: "Bearer t2" }, body: { topic: "home", message: text, priority: 3 } }],
    [{ pushover: { userKey: "u", apiToken: "t3", priority: 2, retry: 30, expire: 600 } },
      { url: "https://api.pushover.net/1/messages.json", body: { user: "u", token: "t3", message: text, priority: 2, retry: 30, expire: 600 } }],
    [{ resend: { apiKey: "t4", fromAddress: "a@example.test", toAddresses: ["b@example.test"] } },
      { url: "https://api.resend.com/emails", headers: { authorization: "Bearer t4" }, body: { from: "a@example.test", to: ["b@example.test"], text } }],
  ] as const) {
    lab.channels = [{ notificationId: "n", name: "Phone", ...channel }];
    lab.sent = [];
    await trouble();
    await settle();
    expect(lab.sent).toMatchObject([expected]);
    closeIncident("crash:shop");
    await settle();
  }
  lab.channels = [{ notificationId: "n", name: "Post", email: { smtpServer: "mail.example.test" } }];
  await trouble();
  await settle();
  expect(notes()[0]).toEqual({ title: "Couldn't send you a message", detail: "“shop” keeps stopping. Switchyard can't use this kind of channel yet. It can use Slack, Discord, Telegram, ntfy, Gotify and others.", result: "failed" });
});
