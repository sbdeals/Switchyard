import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

async function waitFor(description, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(1000);
  }
  throw new Error("Timed out waiting for " + description);
}

/** Fresh test instance only. The workers get separate private homes and only
 * a one-use code on stdin. They run on the runner, outside the server VM. */
export async function checkDevices(page) {
  const origin = new URL(page.url()).origin;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const dir = mkdtempSync(join(tmpdir(), "switchyard-workers-"));
  const workers = [];
  const admin = async (data, path = "/api/devices") => {
    const response = await page.request.fetch(origin + path, {
      method: data ? "POST" : "GET", headers: { origin }, data, maxRedirects: 0,
    });
    assert.equal(response.status(), 200, path + " " + (data?.action ?? "list"));
    return response.json();
  };
  const deviceIds = [];
  let jobId;
  async function pair(name, projectId, roles) {
    const { code } = await admin({ action: "invite" });
    const home = join(dir, name);
    const worker = spawn(process.execPath, [resolve("cli/dist/cli.js"), "join", origin, "--allow-apps", "--name", name], {
      env: { PATH: process.env.PATH, HOME: home, SWITCHYARD_CONFIG: join(home, "config.json") },
      stdio: ["pipe", "ignore", "pipe"],
    });
    workers.push(worker);
    let terminal = "";
    worker.stderr.on("data", chunk => { terminal = (terminal + chunk).slice(-4096); });
    worker.stdin.end(code + "\n");
    const device = await waitFor("pending " + name, async () => {
      assert.equal(worker.exitCode, null, "Worker exited before approval");
      const d = (await admin()).devices.find(entry => entry.name === name && entry.status === "pending");
      return d && terminal.includes(d.fingerprint) && d;
    });
    deviceIds.push(device.id);
    assert.equal(device.machine.docker, true);
    await admin({ action: "approve", roles, projectIds: [projectId], deviceId: device.id, ttlHours: 1 });
    return device.id;
  }
  async function readyOn(deviceId) {
    return waitFor("a healthy, assigned preview", async () => {
      const current = (await admin()).jobs.find(j => j.id === jobId);
      assert.notEqual(current?.status, "failed", "Docker preview failed");
      return current?.status === "ready" && current.deviceId === deviceId && current;
    }, 180);
  }
  const open = page.getByRole("button", { name: "Open preview", exact: true });
  async function openOn(deviceId, name) {
    const job = await readyOn(deviceId);
    assert.match(job.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    await page.getByRole("button", { name: "Preview on " + name, exact: true }).click();
    await page.getByRole("dialog").getByText(job.url, { exact: true }).waitFor();
    const [preview] = await Promise.all([page.waitForEvent("popup"), open.click()]);
    try {
      await preview.getByText(/Hostname:/).first().waitFor();
      assert.equal(preview.url(), job.url + "/");
      assert.equal(await preview.evaluate(() => window.opener === null && !document.referrer), true);
    } finally {
      await preview.close();
    }
    const response = await fetch(job.url, { redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { cookie: "private=preview-canary", authorization: "Bearer preview-canary" } });
    const body = await response.text();
    assert.ok(response.ok && body.includes("Hostname:"), "Preview did not open");
    assert.ok(!body.includes("preview-canary"), "Preview received browser credentials");
    assert.match(response.headers.get("content-security-policy") ?? "", /sandbox/);
  }

  async function drainWithDialogOpen(primary, backup) {
    await page.getByRole("button", { name: "Preview on Test-primary", exact: true }).click();
    await open.waitFor();
    // Pause only browser timers while the real workers hand off the job.
    // This keeps the old dialog visible until the user acts on it.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    try {
      await admin({ action: "drain", deviceId: primary });
      await readyOn(backup);
      const [tab] = await Promise.all([page.waitForEvent("popup"), open.click()]);
      await waitFor("the obsolete preview tab to close", () => tab.isClosed(), 15);
      assert.equal(tab.url(), "about:blank");
      await page.getByText(/The preview moved or stopped/).waitFor();
    } finally {
      await page.clock.resume();
    }
  }

  try {
    await page.clock.install();
    await page.goto(origin + "/devices");
    await page.getByRole("heading", { name: "Devices & AI" }).waitFor();
    const { projectId } = (await admin()).projects[0];
    const primary = await pair("Test-primary", projectId, ["host"]);
    const backup = await pair("Test-backup", projectId, ["host", "failover"]);
    await page.getByRole("heading", { name: "Test-backup" }).waitFor();
    const { job } = await admin({ action: "run", projectId, deviceId: primary,
      task: { kind: "app", image: "traefik/whoami:v1.11.0", port: 80 } });
    jobId = job.id;
    await page.getByRole("link", { name: "Work", exact: true }).click();
    await openOn(primary, "Test-primary");
    await drainWithDialogOpen(primary, backup);
    await openOn(backup, "Test-backup");
    await admin({ action: "cancel", jobId });
    jobId = undefined;
    for (const deviceId of deviceIds) await admin({ action: "revoke", deviceId });
    await waitFor("the revoked workers to exit", () => workers.every(w => w.exitCode !== null));
  } finally {
    if (jobId) await admin({ action: "cancel", jobId }).catch(() => {});
    await Promise.all(workers.map(async worker => {
      if (worker.exitCode !== null || worker.signalCode) return;
      const stopped = once(worker, "exit", { signal: AbortSignal.timeout(15000) });
      worker.kill("SIGTERM");
      await stopped;
    }));
    rmSync(dir, { recursive: true, force: true });
  }
}
