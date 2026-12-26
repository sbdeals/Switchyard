import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertRef, assertSafeVmName, checked, ensure, runTarget } from "../lib.mjs";

const remoteChecks = ["setup", "checkout", "docker", "cli-typecheck", "cli-test",
  "dashboard-build", "dashboard-run", "health", "login", "cleanup"];

function recordSmoke(result, { code, stdout }) {
  const lines = stdout.split(/\r?\n/).filter(line => line.startsWith("SY_CHECK\t"));
  const passed = [];
  for (const line of lines) {
    const [, status, name] = line.split("\t");
    ensure(remoteChecks.includes(name) && ["PASS", "FAIL"].includes(status), "Malformed remote check.");
    result.checks.push({ name: `Remote ${name}`, status });
    if (status === "PASS") passed.push(name);
  }
  ensure(code === 0 && passed.join() === remoteChecks.join() && lines.length === passed.length,
    "Remote smoke failed or did not return all expected checks.");
}

async function listInstances(run, project) {
  const { code, stdout, stderr } = await run("gcloud", [
    "compute", "instances", "list", "--project", project, "--format=json",
  ]);
  // An incomplete aggregated list can have exit code 0 and a warning on stderr.
  ensure(code === 0 && !/warning|error|denied/i.test(stderr ?? ""), "Could not verify the project instance list.");
  const instances = JSON.parse(stdout);
  ensure(Array.isArray(instances) && instances.every(vm => typeof vm?.name === "string"), "Invalid instance list.");
  return instances;
}

export async function deleteVm(run, { project, zone }, name) {
  assertSafeVmName(name);
  try {
    await run("gcloud", ["compute", "instances", "delete", name, "--project", project, "--zone", zone, "--quiet"],
      { timeout: 240_000 });
  } catch {
    // Spot preemption can remove the VM first. Always verify independently.
  }
  const remaining = await listInstances(run, project);
  ensure(!remaining.some(vm => vm.name === name), "VM still present after deletion.");
}

async function preflight(ctx, options, deps, vmName) {
  const { command, preflight } = ctx;
  const { project, branch, sshKey } = options;
  await preflight("Google Cloud CLI", "Install the Google Cloud CLI from https://cloud.google.com/sdk/docs/install and run gcloud init.", async () => {
    await command("gcloud", ["--version"]);
  });
  await preflight("Active gcloud account", "Run gcloud auth login and confirm the active account with gcloud auth list.", async () => {
    const accounts = JSON.parse(await command("gcloud", ["auth", "list", "--filter=status:ACTIVE", "--format=json"]));
    ensure(accounts.some(a => a.account && a.status === "ACTIVE"), "No active account.");
  });
  await preflight("GCP project", `Check gcloud projects describe ${project} and select an accessible --project.`, async () => {
    const info = JSON.parse(await command("gcloud", ["projects", "describe", project, "--format=json"]));
    ensure(info.projectId === project && info.lifecycleState === "ACTIVE", "Project unavailable.");
  });
  const key = resolve(sshKey.replace(/^~(?=[/\\])/, () => homedir()));
  let publicKey, script;
  await preflight("OpenSSH and key pair", `Install OpenSSH and select a private key with a matching .pub file via --ssh-key. For a new pair at an unused path run ssh-keygen -t ed25519 -f "${key}".`, async () => {
    await command("ssh", ["-V"]);
    ensure((await stat(key)).isFile(), "Missing private key.");
    await access(key, constants.R_OK);
    const pub = (await readFile(key + ".pub", "utf8")).trim();
    const match = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) ([a-zA-Z0-9+/]+=*)(?: [^\r\n]*)?$/.exec(pub);
    ensure(match, "Invalid SSH public key.");
    publicKey = `${match[1]} ${match[2]}`;
  });
  await preflight("Remote ref and smoke script", "Choose a published Switchyard --branch or commit SHA and check remote-smoke.sh.", async () => {
    ensure(branch, "No Git ref available.");
    assertRef(branch);
    script = await readFile(new URL("../remote-smoke.sh", import.meta.url), "utf8");
  });
  await preflight("Free Trial billing account", "Spot e2-standard-2 can incur charges. Confirm Free Trial in Cloud Billing Overview, then set SWITCHYARD_FREE_TRIAL_ACCOUNT to that billing account ID for this run only. Otherwise use --dry-run.", async () => {
    // The Billing API exposes the project linkage, but not the console's
    // Free Trial vs Paid status. Never infer trial eligibility from Spot pricing.
    const confirmed = (deps.env ?? process.env).SWITCHYARD_FREE_TRIAL_ACCOUNT;
    ensure(/^[A-F0-9]{6}-[A-F0-9]{6}-[A-F0-9]{6}$/i.test(confirmed ?? ""), "Free Trial account unconfirmed.");
    const billing = JSON.parse(await command("gcloud", ["billing", "projects", "describe", project, "--format=json"]));
    ensure(billing.billingEnabled === true && billing.billingAccountName === `billingAccounts/${confirmed}`,
      "Project is not linked to the confirmed account.");
    return "Project matches operator-confirmed Free Trial account";
  });
  await preflight("Compute access and unused VM name", `Check Compute Engine API access and gcloud compute instances list --project ${project}. Retry with a new run ID if the name exists.`, async () => {
    const existing = await listInstances(ctx.run, project);
    ensure(!existing.some(vm => vm.name === vmName), "VM name already exists.");
  });
  return { key, publicKey, script };
}

export function gcp(options, deps = {}) {
  const { branch, project, zone, machineType, sshUser, runId } = options;
  const vmName = assertSafeVmName(`switchyard-e2e-tmp-${runId.replace(/^sy-matrix-/, "")}`);
  const plan = [
    "Check gcloud, active account, project, OpenSSH and SSH keys",
    "Require a matching operator-confirmed Free Trial billing account before creating billable resources",
    `Create ${vmName} in ${project}/${zone} (SPOT ${machineType}, Ubuntu 24.04, 30 GB, auto-delete after 45m)`,
    `Wait for SSH and stream remote-smoke.sh to test ${branch || "current ref"} with Docker, CLI, dashboard health and login`,
    `Delete ${vmName} and verify absence in the project instance list`,
  ];
  return runTarget("gcp", options, deps, plan, async ctx => {
    const { step, result, run, defer } = ctx;
    result.vmName = vmName;
    const { key, publicKey, script } = await preflight(ctx, options, deps, vmName);
    const temp = await mkdtemp(join(tmpdir(), "sy-matrix-ssh-"));
    // Keep host keys private to this run. SSH identifies any host change
    // between readiness and the smoke command, without editing ~/.ssh.
    try {
      let address;
      await step("Create Spot VM", `Check Spot capacity and Compute permissions in ${zone}. The harness only requests Spot capacity.`, async () => {
        let instanceId;
        defer("Delete VM and verify absence",
          `Check gcloud compute instances list --project ${project}. If ${vmName} belongs to this run, run gcloud compute instances delete ${vmName} --project ${project} --zone ${zone} --quiet.`,
          async () => {
            // A timed-out create may still have succeeded. Spot preemption can
            // also free the name for reuse. Do not delete a replacement VM.
            // Use a zonal lookup. A failed read (including a 404) must not
            // suppress deletion and the independent, project-wide verification.
            let current;
            try {
              const info = await checked(run, "gcloud", ["compute", "instances", "describe", vmName,
                "--project", project, "--zone", zone, "--format=json"]);
              current = JSON.parse(info);
            } catch {
              // If the create itself was ambiguous, use the project listing
              // to rule out losing a name race before attempting deletion.
              if (!instanceId) {
                current = (await listInstances(run, project)).find(vm => vm.name === vmName);
              }
            }
            ensure(!current || (current.labels?.["switchyard-test-matrix"] === runId
              && (!instanceId || current.id === instanceId)), "Refusing to delete another VM.");
            await deleteVm(run, options, vmName);
          });
        const output = await checked(run, "gcloud", [
          "compute", "instances", "create", assertSafeVmName(vmName), "--project", project, "--zone", zone,
          "--machine-type", machineType, "--provisioning-model=SPOT", "--instance-termination-action=DELETE",
          "--max-run-duration=45m", "--image-project=ubuntu-os-cloud", "--image-family=ubuntu-2404-lts-amd64",
          "--boot-disk-size=30GB", "--boot-disk-type=pd-standard", "--boot-disk-auto-delete",
          "--no-service-account", "--no-scopes", `--labels=switchyard-test-matrix=${runId}`,
          "--metadata=block-project-ssh-keys=TRUE", "--metadata-from-file=ssh-keys=-", "--quiet", "--format=json",
        ], { input: `${sshUser}:${publicKey} ${sshUser}\n`, timeout: 300_000 });
        const [instance] = JSON.parse(output);
        instanceId = instance?.id;
        address = instance?.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP;
        ensure(instance?.name === vmName && isIPv4(address), "VM did not return an external IPv4 address.");
        return `${vmName} in ${zone}`;
      });
      const ssh = [
        "-F", "none", "-i", key, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=5",
        "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile="${join(temp, "known_hosts")}"`,
        `${sshUser}@${address}`,
      ];
      await step("SSH readiness", "Check SSH ingress from this host, instance metadata key access, and availability of the private key in ssh-agent.", async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const probe = await run("ssh", [...ssh, "true"], { signal: ctx.signal, timeout: 10_000 });
          if (probe.code === 0) return;
          await ctx.wait(4000);
        }
        ensure(false, "SSH did not become ready.");
      });
      await step("Run remote-smoke.sh", "Check the failed remote step, GitHub access to the requested ref, Ubuntu package mirrors and Docker registry access.", async () => {
        const response = await run("ssh", [...ssh, "bash", "-s", "--", branch, runId],
          { input: script, signal: ctx.signal, timeout: 1_800_000 });
        recordSmoke(result, response);
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
}
