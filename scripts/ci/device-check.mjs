import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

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
  const image = "switchyard-ci-notebook:" + randomUUID();
  const docker = (...args) => run("docker", args, {
    env: { PATH: process.env.PATH, HOME: dir }, timeout: 120_000,
  });
  let built = false;
  const admin = async (data, path = "/api/devices") => {
    const response = await page.request.fetch(origin + path, {
      method: data ? "POST" : "GET", headers: { origin }, data, maxRedirects: 0,
    });
    assert.equal(response.status(), 200, path + " " + (data?.action ?? "list"));
    return response.json();
  };
  const deviceIds = new Set();
  let jobId;
  async function pair(name, projectId, roles, portable = false) {
    const { code } = await admin({ action: "invite" });
    const home = join(dir, name);
    const mode = portable ? ["--allow-image", image] : ["--direct-apps"];
    const worker = spawn(process.execPath, [resolve("cli/dist/cli.js"), "join", origin, "--allow-apps", "--name", name, ...mode], {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: dir, SWITCHYARD_CONFIG: join(home, "config.json") },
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
    deviceIds.add(device.id);
    assert.equal(device.machine.docker, true);
    assert.equal(device.machine.portable, portable ? true : undefined);
    assert.deepEqual(device.projectIds, []);
    assert.deepEqual(device.roles, []);
    await admin({ action: "approve", roles, projectIds: [projectId], deviceId: device.id, ttlHours: 1 });
    return { id: device.id, worker };
  }
  async function readyOn(deviceId) {
    return waitFor("a healthy, assigned preview", async () => {
      const current = (await admin()).jobs.find(j => j.id === jobId);
      assert.notEqual(current?.status, "failed", "Docker preview failed");
      return current?.status === "ready" && !current.moving && current.deviceId === deviceId && current;
    }, 180);
  }
  const deviceTab = name => page.getByRole("main").getByRole("navigation").getByRole("link", { name, exact: true });
  const dialog = page.getByRole("dialog");

  async function checkMobile() {
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const fits = async name => assert.ok(await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth), name + " overflows on mobile");

    await deviceTab("Jobs").click();
    await page.getByRole("button", { name: "App preview", exact: true }).waitFor();
    await fits("Jobs");
    await deviceTab("Models").click();
    await page.getByRole("heading", { name: "Built-in analyzer", exact: true }).waitFor();
    await page.getByRole("button", { name: "Connect model", exact: true }).waitFor();
    await fits("Models");
    await deviceTab("Access").click();
    await page.getByRole("button", { name: "Invite", exact: true }).waitFor();
    await fits("Access");
    await deviceTab("Computers").click();
    await page.getByRole("heading", { name: "No computers paired", exact: true }).waitFor();
    await fits("Computers");
    await page.getByRole("button", { name: "Pair computer", exact: true }).click();
    assert.equal(await dialog.getByRole("checkbox", { name: "App hosting with Docker" }).isChecked(), false);
    const model = dialog.getByRole("checkbox", { name: "A local model" });
    assert.equal(await model.isChecked(), false);
    await model.check();
    await dialog.getByRole("combobox", { name: "Local AI to share" }).waitFor();
    await dialog.getByRole("button", { name: "Get code", exact: true }).waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), "Pairing overflows on mobile");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.setViewportSize(desktop);
  }

  async function launchPreview(projectId, deviceId) {
    // A host-only worker has no shared pool grant. Its row must target that
    // computer and its single approved project without another selection.
    const task = { kind: "app", image: "traefik/whoami:v1.11.0", port: 80 };
    await page.getByRole("button", { name: "Preview for Test-primary", exact: true }).click();
    assert.equal(await dialog.getByLabel("Project").inputValue(), projectId);
    assert.equal(await dialog.getByLabel("Run on").inputValue(), deviceId);
    await dialog.getByLabel("Docker Hub image").fill(task.image);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + "/api/devices" && r.request().method() === "POST"),
      dialog.getByRole("button", { name: "Start preview", exact: true }).click(),
    ]);
    assert.equal(response.status(), 200, "Start preview");
    jobId = (await response.json()).job.id;
    assert.deepEqual(response.request().postDataJSON(), { action: "run", projectId, deviceId, task });
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await deviceTab("Jobs").getAttribute("aria-current"), "page");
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

  async function stopAndRevoke() {
    await admin({ action: "cancel", jobId });
    jobId = undefined;
    for (const deviceId of deviceIds) {
      await admin({ action: "revoke", deviceId });
      deviceIds.delete(deviceId);
    }
    await waitFor("the revoked workers to exit", () => workers.every(w => w.exitCode !== null || w.signalCode));
  }

  async function request(path, note) {
    const payload = note === undefined ? { method: "GET" } : {
      method: "POST", contentType: "application/x-www-form-urlencoded",
      body: Buffer.from(new URLSearchParams({ note }).toString()).toString("base64"),
    };
    const reply = await admin({ action: "request", jobId, path, ...payload });
    assert.equal(reply.status, 200);
    return Buffer.from(reply.body, "base64").toString("utf8");
  }

  async function writeNote(note, count) {
    const html = await request("/save", note);
    assert.ok(html.includes(`id="count">${count}</span>`));
    for (const key of ["file", "sqlite"]) assert.ok(html.includes(`id="${key}">${note}</output>`));
  }

  async function readNote(deviceId, expected, count) {
    const job = await readyOn(deviceId);
    assert.equal(job.portable, true);
    assert.equal(job.url, "/devices/apps/" + jobId);
    assert.ok(job.savedAt > 0 && job.savedBytes > 0);
    const { file, sqlite, instance, count: rows } = JSON.parse(await request("/state"));
    assert.equal(file, expected);
    assert.equal(sqlite, expected);
    assert.equal(rows, count);
    assert.match(instance, /^[a-f0-9]{32}$/);
    return instance;
  }

  async function openNotebook(link, path, note, count, { save = false } = {}) {
    const [viewer] = await Promise.all([page.waitForEvent("popup"), link.click()]);
    try {
      const frame = viewer.frameLocator('iframe[title="Device app"]');
      await frame.locator('body[data-assets="ready"]').waitFor();
      assert.equal(await frame.locator("body").evaluate(() => {
        try { return !!parent.document; } catch { return false; }
      }), false, "App can read the dashboard");
      if (save) {
        await frame.getByLabel("Write a note").fill(note);
        await frame.getByRole("button", { name: "Save", exact: true }).click();
        // The successful form reply replaces the sandboxed frame.
        await frame.locator("#file").filter({ hasText: note }).waitFor();
      }
      assert.equal(await frame.locator("#count").textContent(), String(count));
      for (const id of ["file", "sqlite"]) assert.equal(await frame.locator("#" + id).textContent(), note);
      assert.equal(viewer.url(), origin + path);
      assert.equal(await viewer.evaluate(() => window.opener === null && !document.referrer), true);
    } finally {
      await viewer.close();
    }
  }

  async function checkPortableApp(projectId) {
    await docker("build", "--quiet", "--tag", image, fileURLToPath(new URL("./portable-app/", import.meta.url)));
    built = true;
    const first = await pair("Notebook-one", projectId, ["host", "failover"], true);
    const second = await pair("Notebook-two", projectId, ["host", "failover"], true);
    const { job } = await admin({ action: "run", projectId, deviceId: first.id, task: { kind: "app", image, port: 8080 } });
    jobId = job.id;
    const original = await readNote(first.id, "", 0);
    const link = page.getByRole("link", { name: "Open app", exact: true });
    const path = await link.getAttribute("href");
    assert.equal(path, "/devices/apps/" + jobId);
    await openNotebook(link, path, "Ready to move", 1, { save: true });
    await admin({ action: "move", jobId, deviceId: second.id });
    const moved = await readNote(second.id, "Ready to move", 1);
    assert.notEqual(moved, original);
    await openNotebook(link, path, "Ready to move", 1);

    // No further read, graceful drain, periodic save or retry between the
    // confirmed POST and loss of its worker. Both stores must survive it.
    await writeNote("Saved before disconnect", 2);
    const exit = once(second.worker, "exit", { signal: AbortSignal.timeout(15_000) });
    assert.ok(second.worker.kill("SIGKILL"));
    const [, signal] = await exit;
    assert.equal(signal, "SIGKILL");
    const recovered = await readNote(first.id, "Saved before disconnect", 2);
    assert.notEqual(recovered, moved);
    assert.notEqual(recovered, original);
    assert.equal(await link.getAttribute("href"), path);
    await openNotebook(link, path, "Saved before disconnect", 2);
    await writeNote("Ready for more", 3);
    await stopAndRevoke();
  }

  try {
    await page.clock.install();
    await page.goto(origin + "/devices");
    await page.getByRole("heading", { name: "Devices & AI" }).waitFor();
    await checkMobile();
    const { projects, audit } = await admin();
    assert.ok(!audit.some(e => e.action === "invite"), "Opening pairing issued a code before Get code");
    const { projectId } = projects[0];
    const { id: primary } = await pair("Test-primary", projectId, ["host"]);
    const { id: backup } = await pair("Test-backup", projectId, ["host", "failover"]);
    await page.getByRole("heading", { name: "Test-backup" }).waitFor();
    await launchPreview(projectId, primary);
    await openOn(primary, "Test-primary");
    await drainWithDialogOpen(primary, backup);
    await openOn(backup, "Test-backup");
    await stopAndRevoke();
    await checkPortableApp(projectId);
  } finally {
    if (jobId) await admin({ action: "cancel", jobId }).catch(() => {});
    for (const deviceId of deviceIds) await admin({ action: "revoke", deviceId }).catch(() => {});
    try {
      await Promise.all(workers.map(async worker => {
        if (worker.exitCode !== null || worker.signalCode) return;
        const stopped = once(worker, "exit", { signal: AbortSignal.timeout(15000) });
        worker.kill("SIGTERM");
        await stopped;
      }));
      if (built) {
        await waitFor("the notebook containers to exit", async () =>
          !(await docker("ps", "--all", "--quiet", "--filter", "ancestor=" + image)).stdout.trim());
        await docker("image", "rm", image);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
