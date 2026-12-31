import assert from "node:assert/strict";
import test from "node:test";
import { endpoints, hasCredentialMount, runArgs, writerEndpoint } from "./postgrest-provision.mjs";

for (const [machine, names] of [["windows", ["syha-pg-w", "syha-pg-b-w"]], ["mac", ["syha-pg-m", "syha-pg-b-m"]]]) {
  test(machine + " rejects an API with a substituted credential or an extra mount", () => {
    const other = writerEndpoint(machine, "trial root");
    const api = endpoints(machine, "trial root").find(entry => entry.id === other.id);
    for (const entry of [api, other]) {
      const mount = { Type: "bind", Source: entry.uri, Destination: "/switchyard-uri", RW: false };
      assert.equal(hasCredentialMount(entry, [mount]), true);
      assert.equal(hasCredentialMount(entry, []), false);
      assert.equal(hasCredentialMount(entry, [mount, mount]), false);
      for (const override of [{ Source: entry === api ? other.uri : api.uri }, { Source: entry.auth },
        { Source: undefined }, { Type: "volume" }, { Destination: "/other" }, { RW: true }, { RW: undefined }]) {
        assert.equal(hasCredentialMount(entry, [{ ...mount, ...override }]), false);
      }
    }
  });
  test(machine + " adds only the opposite primary writer with an independent private URI", () => {
    const index = machine === "windows" ? 1 : 0;
    const api = endpoints(machine, "trial root")[index];
    const writer = writerEndpoint(machine, "trial root");
    assert.equal(api.primary, false);
    assert.equal(writer.db, names[index]);
    assert.equal(writer.name, index === 1 ? "syha-writer-m" : "syha-writer-w");
    assert.equal(writer.forward, index === 1 ? 49623 : 49621);
    assert.equal(writer.auth, api.auth);
    assert.notEqual(writer.uri, api.uri);
    const args = runArgs(writer, "owner", 1000);
    assert.equal(args[args.indexOf("--publish") + 1], "127.0.0.1:" + (49626 + index) + ":3000");
    assert.ok(args.includes("PGRST_DB_PRE_REQUEST=public.check_writes"));
    assert.ok(args.includes("PGRST_DB_ANON_ROLE=web_anon"));
    assert.ok(!args.join(" ").includes(api.auth));
  });
  test(machine + " publishes only the two designated APIs with a single read-only credential mount", () => {
    const apps = endpoints(machine, "trial root");
    assert.deepEqual(apps.map(app => app.db), names);
    assert.deepEqual(apps.map(app => app.name), ["syha-web-w", "syha-web-m"]);
    for (const [i, app] of apps.entries()) {
      const argv = runArgs(app, "trial-owner", 1000);
      const value = flag => argv[argv.indexOf(flag) + 1];
      assert.equal(value("--network"), "syha-isolated");
      assert.equal(value("--publish"), "127.0.0.1:" + (49624 + i) + ":3000");
      assert.equal(value("--mount"), "type=bind,source=" + app.uri + ",target=/switchyard-uri,readonly");
      assert.equal(argv.filter(a => a === "--mount").length, 1);
      assert.ok(!argv.join(" ").includes(app.auth));
      assert.ok(!argv.some(a => a.includes("postgresql://")));
      for (const item of ["PGRST_DB_URI=@/switchyard-uri", "PGRST_DB_ANON_ROLE=web_anon",
        "PGRST_DB_CHANNEL_ENABLED=false", "PGRST_DB_PRE_REQUEST=public.check_writes",
        "PGRST_OPENAPI_MODE=disabled", "PGRST_DB_CONFIG=false", "--pull=never", "--read-only"]) {
        assert.ok(argv.includes(item), item);
      }
      assert.match(argv.at(-1), /^postgrest\/postgrest@sha256:[a-f0-9]{64}$/);
    }
  });
}
