// A piece of the backup program, with a Docker that writes down what it is told.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

/** Everything the program can do, without its last part, which starts it. */
const PROGRAM = readFileSync(path.join(__dirname, "backup.sh"), "utf8").split("# ---- the start ---")[0];
const DOCKER = `docker(){
  echo "$*" >>"$ROOT/words"
  case "$*" in
    *"-v :/to"*) echo "invalid spec: :/to: empty section between colons" >&2; return 125 ;;
    *switchyard.wakes=*) for word; do case $word in switchyard.wakes=*) echo "\${word#*=}" >"$ROOT/list" ;; esac; done ;;
    *'"switchyard.wakes"'*) cat "$ROOT/list" ;;
  esac
}`;

it.skipIf(process.platform !== "linux")("an app that is off has no place yet for data without a name, and nothing goes wrong because of that", () => {
  const root = mkdtempSync(path.join(tmpdir(), "switchyard-off-"));
  try {
    const volume = "a".repeat(64);
    for (const folder of ["tmp/now", "backups/copy/volumes"]) mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, "backups/copy/volumes", `${volume}.at`), "shop\t/data\n");
    const program = `${PROGRAM}\n${DOCKER}\nme=me; img=img; put_beside copy ${volume} "" "" && complete && wake && echo fine`;
    const { stdout } = spawnSync("bash", ["-c", program.replaceAll("/tmp/", `${root}/tmp/`).replaceAll("/backups", `${root}/backups`)], { encoding: "utf8", env: { ...process.env, ROOT: root } });
    expect(stdout.split("\n").filter(Boolean)).toEqual([`problem\tplace\t\t${volume}\t`, "fine"]);
    // Nobody is left behind who has to be woken.
    expect(readFileSync(path.join(root, "words"), "utf8").trim().split("\n").at(-1)).toBe("rm -f switchyard-backup-copy");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
