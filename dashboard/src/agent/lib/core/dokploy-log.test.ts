import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actAs } from "./actor";
import { listActivity } from "./activity";
import { all, closeDb } from "./db";
import { describeChange, writeDownChange } from "./dokploy-log";
import { asOneAction } from "./grouping";
import { rememberName } from "./names";

vi.mock("server-only", () => ({}));

beforeEach(() => {
  vi.stubEnv("SWITCHYARD_DB", ":memory:");
  rememberName("a1", "shop", "My business");
  rememberName("p1", "My business");
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

describe("what a call to Dokploy means", () => {
  it.each([
    ["application.deploy", { applicationId: "a1" }, "Put shop online"],
    ["application.stop", { applicationId: "a1" }, "Stopped shop"],
    ["compose.delete", { composeId: "a1", deleteVolumes: true }, "Deleted shop"],
    ["postgres.saveEnvironment", { postgresId: "a1", env: "PASSWORD=x" }, "Changed the variables of shop"],
    ["domain.create", { applicationId: "a1", host: "x.test" }, "Gave shop an address"],
    ["mounts.update", { mountId: "m", applicationId: "a1", type: "volume" }, "Changed the storage of shop"],
    ["mounts.update", { mountId: "m", applicationId: "a1", content: "<h1>New</h1>" }, "Changed a file of shop"],
    ["mounts.create", { applicationId: "a1", type: "file", content: "x" }, "Gave shop a file"],
    ["project.create", { name: "Home" }, "Made the project Home"],
    ["project.remove", { projectId: "p1" }, "Deleted the project My business"],
    ["application.saveDockerProvider", { applicationId: "a1", password: "x" }, "Changed where shop comes from"],
    ["application.somethingNew", { applicationId: "a1" }, "Changed shop"],
    ["backup.manualBackupMySql", { backupId: "b" }, "Made a backup of a database"],
    ["cluster.somethingNew", {}, "Changed something in Dokploy, which runs the apps"],
  ])("%s", (path, body, title) => {
    expect(describeChange(path, body)?.title).toBe(title);
  });

  it("names a new app before anybody has loaded the list", () => {
    expect(describeChange("application.create", { name: "blog", environmentId: "e" }, { applicationId: "new" }))
      .toMatchObject({ title: "Added blog", target: { kind: "application", id: "new", name: "blog" } });
  });

  it("does not treat a name with $& in it as a pattern", () => {
    expect(describeChange("project.create", { name: "100% $& Co" })?.title).toBe("Made the project 100% $& Co");
  });

  it("keeps quiet about calls that change nothing", () => {
    expect(describeChange("destination.testConnection", {})).toBeNull();
    expect(describeChange("ai.suggest", {})).toBeNull();
  });
});

describe("the activity list", () => {
  it("has no line for what Switchyard does on the side, but knows that such a deployment is its own", () => {
    writeDownChange({ path: "compose.redeploy", body: { composeId: "a1" }, ms: 300, quiet: true });
    writeDownChange({ path: "compose.update", body: { composeId: "a1" }, ms: 300, quiet: true });
    expect(listActivity()).toEqual([]);
    expect(all("SELECT service_id, title, entry_id FROM deployments")).toEqual([{ service_id: "a1", title: "Rebuild deployment", entry_id: null }]);
  });

  it("doesn't know whether something was done when Dokploy didn't answer in time, and says so", () => {
    const error = new Error("Dokploy application.stop timed out after 30000ms.", { cause: Object.assign(new Error("timeout"), { name: "TimeoutError" }) });
    writeDownChange({ path: "application.stop", body: { applicationId: "a1" }, ms: 30_000, error });
    expect(listActivity()[0]).toMatchObject({ title: "Stopped shop", result: "unknown", error: "Dokploy, the program that runs your apps, didn't answer, so nobody knows whether it was done.", ms: 30_000 });
  });

  it("says what a broken connection means, and that something was stopped or is gone", async () => {
    const reason = async (error: Error) => {
      await expect(asOneAction({ actor: { kind: "assistant", name: "Friday" }, action: "assistant.app_power", title: "Restart shop" }, () => Promise.reject(error))).rejects.toBe(error);
      const [{ result, error: words }] = listActivity();
      return `${result}: ${words}`;
    };
    expect(await reason(new TypeError("fetch failed"))).toBe("failed: Dokploy, the program that runs your apps, didn't answer, so nobody knows whether it was done.");
    expect(await reason(new DOMException("This operation was aborted", "AbortError"))).toBe("failed: It was stopped before it was done.");
    expect(await reason(new Error('Dokploy application.one failed (404): {"message":"Application not found"}'))).toBe("failed: It isn't there anymore.");
    writeDownChange({ path: "application.stop", body: { applicationId: "a1" }, ms: 3, error: new TypeError("fetch failed") });
    expect(listActivity()[0]).toMatchObject({ title: "Stopped shop", result: "failed", error: expect.stringContaining("didn't answer") });
  });

  it("says who did it, and never what was in the call", () => {
    writeDownChange({ path: "application.saveEnvironment", body: { applicationId: "a1", env: "KEY=very-secret" }, email: "me@example.test", ms: 5 });
    actAs({ kind: "assistant", name: "Friday" }, () =>
      writeDownChange({ path: "application.stop", body: { applicationId: "a1" }, ms: 5 }));
    writeDownChange({ path: "application.deploy", body: { applicationId: "a1" }, ms: 5 });
    const list = listActivity();
    expect(list.map(({ actor, title }) => [actor.kind, title])).toEqual([
      ["system", "Put shop online"], ["assistant", "Stopped shop"], ["owner", "Changed the variables of shop"],
    ]);
    expect(list[0].target).toEqual({ kind: "application", id: "a1", name: "shop", project: "My business" });
    expect(JSON.stringify(list)).not.toContain("very-secret");
  });

  it("says when it did not work, without passwords from the answer", () => {
    writeDownChange({ path: "application.deploy", body: { applicationId: "a1" }, error: new Error("failed: https://user:pa55word@host/x"), ms: 1 });
    expect(listActivity()[0]).toMatchObject({ result: "failed" });
    expect(listActivity()[0].error).not.toContain("pa55word");
  });

  it("shows an action from the moment it begins, and how it ended in the same line", async () => {
    let finish = () => {};
    const target = { kind: "application" as const, id: "a1", name: "shop", project: "My business" };
    const work = asOneAction(
      { actor: { kind: "assistant", name: "Friday" }, action: "assistant.publish_page", title: "Put shop online" },
      () => new Promise<void>((resolve) => { finish = resolve; }), () => ({ title: "Put shop online: its page opens", target }),
    );
    expect(listActivity()).toMatchObject([{ title: "Put shop online", result: "waiting", target: null, ms: null }]);
    finish();
    const { id } = await work;
    expect(listActivity()).toMatchObject([{ id, title: "Put shop online: its page opens", result: "done", target, ms: expect.any(Number) }]);
  });

  it("shows one action of the assistant as one entry, with its parts underneath", async () => {
    const friday = { kind: "assistant" as const, name: "Friday" };
    await actAs(friday, () => asOneAction({ actor: friday, action: "assistant.put_online", title: "Put blog online" }, async () => {
      writeDownChange({ path: "application.create", body: { name: "blog" }, answer: { applicationId: "b1" }, ms: 1 });
      await Promise.resolve();
      writeDownChange({ path: "application.deploy", body: { applicationId: "b1" }, ms: 1 });
    }));
    expect(listActivity()).toHaveLength(1);
    expect(listActivity()[0]).toMatchObject({
      title: "Put blog online", detail: "Added blog\nPut an app online", target: { id: "b1", name: "blog" }, result: "done",
    });
    await expect(asOneAction({ actor: friday, action: "x", title: "Try" }, async () => { throw new Error("no room"); })).rejects.toThrow("no room");
    expect(listActivity()[0]).toMatchObject({ title: "Try", result: "failed", error: "no room" });
  });
});
