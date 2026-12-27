# Switchyard verification matrix

Run from the repository root with Node.js 22 and Git. The harness uses only Node built-ins. No local npm install is needed.

## Windows Docker Desktop

Start Docker Desktop with Linux containers, then run this in Windows PowerShell 5.1 or PowerShell 7.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\test-matrix\run-windows.ps1
```

For a preview, append `-DryRun`. The wrapper also accepts `-Branch main -Port 43121 -OutDir .\results`. Use `pwsh` in place of `powershell` to launch PowerShell 7.

## Choose a target

| Target | What it verifies |
| --- | --- |
| `windows-docker` | Local Linux Docker engine on Windows, macOS or Linux. Builds the dashboard, starts it on loopback, probes the public pages and runs CLI typecheck in a separate Node 22 container. |
| `cursor-cloud` | Inside the Cursor Cloud nested VM, checks Linux, readable/writable KVM, kernel modules, Docker, an active Swarm manager and Dokploy prerequisites via `scripts/doctor.sh`. Adds a second container that resolves the dashboard by name and fetches its health over a new attachable overlay. |
| `gcp` | Creates one disposable [Ubuntu 24.04 VM](https://cloud.google.com/compute/docs/images/os-details), streams the smoke script over SSH, installs missing tools, fetches the published ref, runs CLI typecheck and tests, builds and probes the dashboard, then verifies VM deletion. See the billing check below. |

```sh
node scripts/test-matrix/run.mjs --target all --dry-run
node scripts/test-matrix/run.mjs --target windows-docker
node scripts/test-matrix/run.mjs --target cursor-cloud
node scripts/test-matrix/run.mjs --target gcp --branch main --dry-run
node scripts/test-matrix/run.mjs --target all --out-dir test-matrix-artifacts
```

`all` runs sequentially from the current host. It does not provision a Cursor environment. A missing prerequisite produces `BLOCKED` with a suggested fix, and the remaining targets still run. Use `--dry-run` to see the plan without contacting Docker or Google Cloud.

By default, local checks use your working tree, including uncommitted changes. Set `--branch` to a locally available branch, tag or commit. A different commit is checked out in a temporary clone. GCP fetches the ref from `https://github.com/sbdeals/Switchyard.git` without credentials. Use a trusted, published ref. A local-only branch cannot be tested remotely.

### Docker and Cursor safety

- Each run uses a random `sy-matrix-<id>`, label `switchyard.test-matrix=<runId>`, and image `switchyard-matrix-test:<runId>` (Cursor adds `-cursor`). The dashboard publishes container port 3001 only on `127.0.0.1`. Omit `--port` for an available port. An occupied port blocks startup.
- The dashboard gets throwaway credentials and no Docker socket. Both `/api/health` and `/login` must return HTTP 200 without exposing the test credentials in headers or body. Health must identify the run. Login must show the Switchyard sign-in page. These are public endpoint checks and require no real Dokploy login.
- Run Cursor on a dedicated Linux VM with `/dev/kvm` and an active Swarm manager. The harness never initializes or leaves Swarm. It reports `vxlan`, `overlay` and `ip_vs` visibility. Peers use direct DNS, so missing IPVS alone does not fail a working overlay.
- On completion, failure, Ctrl+C or SIGTERM, cleanup finds the run's containers and network by label, removes them and the labeled image tag, then checks again. Build caches and other deployments are left alone. `--keep-artifacts` retains the `windows-docker` dashboard and image for debugging. Cursor and GCP always clean up.

### GCP free-only preflight

**Spot capacity can cost money.** Google's [Free Tier](https://cloud.google.com/free/docs/free-cloud-features) covers limited non-preemptible `e2-micro` use. The requested `e2-standard-2` Spot default is outside that allowance. Use a [Free Trial billing account](https://cloud.google.com/signup-faqs) that has **not** been upgraded. If you cannot confirm this in Billing Overview, use `--dry-run`.

1. Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) and OpenSSH. Run `gcloud auth login`. Confirm project access with `gcloud projects describe switchyard-dev`. The project needs Compute Engine enabled, permission to read its billing link and create, inspect, list and delete VMs, a default network with SSH ingress from your address, and instance metadata SSH keys enabled.
2. Select a private key with an adjacent `.pub` file. For a new pair at an unused path, run `ssh-keygen -t ed25519 -f ~/.ssh/switchyard_gcp`. Load passphrase-protected keys into `ssh-agent`.
3. Confirm **Free Trial** in Cloud Billing Overview immediately before each run. Replace the placeholder below with that account ID for this command only. The harness [checks the project's billing link](https://cloud.google.com/sdk/gcloud/reference/billing/projects/describe) and blocks missing or mismatched confirmation. It cannot independently verify trial status. Providing a paid account ID can result in charges.

```sh
SWITCHYARD_FREE_TRIAL_ACCOUNT=YOUR-TRIAL-ACCOUNT-ID node scripts/test-matrix/run.mjs --target gcp --branch main
```

Defaults are `--project switchyard-dev --zone us-east1-b --machine-type e2-standard-2 --ssh-user switchyard-box --ssh-key ~/.ssh/switchyard_gcp`. Each VM uses Spot provisioning, a 30 GB auto-deleting boot disk, the public key and no service account. The private key stays local.

VM names must match `^switchyard-e2e-tmp-[a-z0-9-]+$`. The CLI accepts no VM name. `switchyard-dev-1`, `prod*` and `live*` are protected. Teardown is armed before creation and runs even if SSH or smoke fails. It checks for a replacement VM, requests deletion with `--quiet`, then verifies absence using the project's JSON instance list. A [45-minute VM time limit with DELETE](https://cloud.google.com/compute/docs/instances/limit-vm-runtime) provides a fallback if the client disappears.

## Reports and exit status

The default files are `test-matrix-artifacts/report.json` and `test-matrix-artifacts/report.md`. Use `--out-dir <dir>` or override each filename with `--json <path>` and `--markdown <path>`. Explicit paths are relative to the current directory. Reusing paths replaces prior reports.

JSON schema `1.0.0` records the run ID, timestamps, duration, ref, dry-run flag, host, summary counts and overall status, plus each target's checks, timing and remediation. Markdown shows the same results and teardown badges. `teardownVerified` is `true` for verified removal, `false` for unverified removal and `null` when no teardown was required or resources were retained.

Successful runs exit 0. Plans also exit 0 and mark targets `SKIPPED`. Any `FAIL`, `BLOCKED`, interruption or report error exits nonzero. Failed cleanup fails the target. A forced process kill or host outage can prevent local cleanup. If teardown is unverified, check the exact run label with `docker ps -a --filter label=switchyard.test-matrix=<runId>` or check `gcloud compute instances list --project switchyard-dev` and follow the report's instructions.

## GitHub Actions

Open **Actions → Test matrix → Run workflow**, select the branch, choose `target` and set `dry_run` if desired. The manual workflow never provisions a cloud VM.

| Input | Jobs |
| --- | --- |
| `all` (default) | Both unit runners and the Ubuntu Docker smoke |
| `unit` | Unit tests and all-target dry runs on Ubuntu and Windows |
| `windows-cli` | Windows unit tests, dry run and wrapper check |
| `ubuntu-docker` | Ubuntu runner's Docker daemon using `windows-docker` |

`dry_run` defaults to false and changes the Ubuntu Docker smoke to a plan. Download `test-matrix-harness-<runner>` and `test-matrix-ubuntu-docker` from the run's **Artifacts** section. Each contains the JSON and Markdown pair and is retained for seven days. Regular CI also runs the harness unit suite.

```sh
node --test scripts/test-matrix/test-matrix.test.mjs
bash -n scripts/test-matrix/remote-smoke.sh
```
