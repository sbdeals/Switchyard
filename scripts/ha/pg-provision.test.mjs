import assert from "node:assert/strict";
import test from "node:test";
import { trialDocker } from "./pg-provision.mjs";

const windows = "npipe:////./pipe/dockerDesktopLinuxEngine";
const home = "/Users/trial";
const mac = "unix://" + home + "/.docker/run/docker.sock";

function fixture(winEndpoint, macEndpoint) {
  const commands = [];
  const run = (program, args, input, quiet) => {
    const remote = program === "ssh";
    if (remote) {
      assert.ok(args.includes("-oStrictHostKeyChecking=yes"));
      assert.ok(args.includes("-oBatchMode=yes"));
      if (args.at(-1) === 'printf %s "$HOME"') return home;
      assert.match(args.at(-1), /^'\/Applications\/Docker\.app\/Contents\/Resources\/bin\/docker' '--context' 'desktop-linux' /);
    } else {
      assert.equal(program, "docker.exe");
      assert.deepEqual(args.slice(0, 2), ["--context", "desktop-linux"]);
    }
    const command = remote ? args.at(-1).replaceAll("'", "").split(" ").slice(3) : args.slice(2);
    commands.push({ remote, command, input, quiet });
    if (command[0] === "context") {
      assert.deepEqual(command, ["context", "inspect", "desktop-linux", "--format", "{{.Endpoints.docker.Host}}"]);
      return remote ? macEndpoint : winEndpoint;
    }
  };
  return { commands, run };
}

test("both desktop endpoints are checked before exposing the scoped PostgreSQL commands", () => {
  const { commands, run } = fixture(windows, mac);
  const docker = trialDocker(run);
  assert.deepEqual(commands.map(item => item.remote), [false, true]);
  for (const host of ["windows", "mac"]) {
    for (const args of [["network", "create"], ["volume", "create"], ["run"], ["exec", "-i"], ["port"]]) {
      docker(host, args, "stdin", true);
      assert.deepEqual(commands.at(-1), { remote: host === "mac", command: args, input: "stdin", quiet: true });
    }
  }
});

test("a redirected desktop-linux context fails before any Docker operation on either engine", () => {
  for (const [winEndpoint, macEndpoint] of [
    ["tcp://example.invalid:2375", mac], ["npipe:////./pipe/other", mac],
    [windows, "ssh://example.invalid"], [windows, "unix:///var/run/docker.sock"],
    [windows, "unix:///Users/other/.docker/run/docker.sock"], [windows, mac + ".backup"],
  ]) {
    const { commands, run } = fixture(winEndpoint, macEndpoint);
    assert.throws(() => trialDocker(run), /Expected the local Docker Desktop endpoint/);
    assert.ok(commands.every(item => item.command[0] === "context"));
  }
});
