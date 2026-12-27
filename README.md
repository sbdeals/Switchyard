# Switchyard

**Run your apps on your own server. See how they connect.**

**Switchyard** is an open-source, Railway-style PaaS built on
[Dokploy](https://dokploy.com). Deploy apps, databases and Compose stacks on
your own machine or server. The dashboard shows them on one canvas alongside
their environment variable references and AI model connections. The
[MCP server](mcp/README.md) exposes Dokploy operations as Model Context Protocol
tools for [OpenAI Codex](https://developers.openai.com/codex/mcp/),
[Claude Code](https://claude.com/claude-code) and Cursor.

**[Download for Windows](https://github.com/sbdeals/Switchyard/releases/latest/download/Switchyard-Setup-Windows.exe)**
· **[Download for Mac (Apple Silicon)](https://github.com/sbdeals/Switchyard/releases/latest/download/Switchyard-Mac-AppleSilicon.dmg)**
· **[Install on Linux](#linux-server-or-desktop)**

![A web app, an API and a worker, with arrows to the Postgres and Redis they use](docs/images/hero-canvas.png)

https://github.com/user-attachments/assets/60ac31d6-b5f5-452b-a597-b0219133c061

<p align="center">30-second showreel · <a href="https://github.com/sbdeals/Switchyard/releases/download/v0.2.0/Switchyard-showreel.mp4">full quality</a> · <sub>Music: <a href="https://pixabay.com/music/house-house-lounge-592610/">&quot;House Lounge&quot; by VelarioMusic (Pixabay)</a></sub></p>

## Start from what you have

| Start with | First step |
| --- | --- |
| A repository or container | Open **Add app** and choose the Git or Docker option. |
| A folder | Run `switchyard deploy ./my-app --check` to inspect the upload, then `switchyard deploy ./my-app`. |
| An idea | Describe it in [Blueprints](docs/blueprints.md), review the proposed stack and deploy. |
| A model, spare computer or VM | Open [Devices](docs/devices.md) to connect AI, pair a worker or delegate one project. |

These commands and Devices use the matching CLI and dashboard from this
branch. For a quick test, open **Devices → Jobs → App preview**, select
an approved Docker host and run `nginx:alpine` on port 80.
[Portable apps](docs/devices.md#move-an-app-and-keep-its-address)
keep the same private dashboard link and saved `/data` when they move.

## What to expect

**[Switchyard 1.2.0](CHANGELOG.md#120)** lets you [connect an AI agent](mcp/README.md#share-one-project)
to a single project or environment. Viewers can inspect services and deployments.
Operators can also start and stop existing services.

The dashboard starts in **Simple**. The
[three-step guide](docs/dashboard-guide.md#first-run) helps you launch an app,
connect AI or build an automation. Switch to **Pro** to keep more controls in
view. In either mode, **More tools** (`Cmd+K` or `Ctrl+K`) finds pages and
actions. Short transitions follow your system's reduced-motion setting.

- In **Workspace**, inspect connections on the canvas, investigate incidents in
  [Replay](docs/astra-creation.md) and inspect private message routing in
  [Wire Bus](dashboard/README.md#wire-bus-and-compute-routing).
- In [Agent](dashboard/AGENT_RUNTIME.md), ask a connected model to use tools
  or pick one of 57 tools yourself. Set approvals per project and tool,
  including for shell commands inside running app containers.
- In **Automations → Agents**, check a connection and draft a workflow with
  Claude Code, OpenAI Codex or a saved provider. You can also copy the prompt
  and paste your agent's reply for review.
- In **Website**, open a project's sites and record which teams should have
  access. Each website still handles visitor authentication and permissions.
- In **Stacks & AI**, compare 17 [Local AI models and companion tools](docs/ai-nodes.md#plan-hardware-and-privacy)
  by hardware and privacy goal, or choose a business or home stack.
- In **Health & Backups**, investigate issues or schedule [backups](docs/BACKUP_STORAGE.md).
  Each schedule copies one database or volume. **Back up Everything** needs
  extra setup for settings, workflows and logs outside those sources.
- Try the [document tracker and home automation kits](kits/README.md) as standalone apps
  or preview their deployment plans with [Blueprints](docs/blueprints.md).
- The catalog has more than 850 ready-made apps, including Immich,
  Paperless-ngx, n8n and Plex.
- On **Linux**, Traefik routes traffic to your apps. You can also manage your
  services in Dokploy's own dashboard on port 3000 by default.
- On **Windows and macOS**, the
  [desktop app](#windows--macos-the-desktop-app-easiest-no-terminal) can
  install Docker Desktop for you. Automatically generated app links may fail
  to open ([#170](https://github.com/sbdeals/Switchyard/issues/170)).

## Quick setup

### Windows & macOS: the desktop app (easiest, no terminal)

The desktop app handles setup, including Docker Desktop if you need it.

1. **Download the installer** — these links always fetch the newest version:

   **[⬇ Download for Windows](https://github.com/sbdeals/Switchyard/releases/latest/download/Switchyard-Setup-Windows.exe)**
   · **[⬇ Download for Mac (Apple Silicon)](https://github.com/sbdeals/Switchyard/releases/latest/download/Switchyard-Mac-AppleSilicon.dmg)**

   Prefer browsing the [release page](https://github.com/sbdeals/Switchyard/releases/latest)?
   Its notes open with a "which file do I download" table — everything else
   under Assets is auto-updater plumbing you can ignore.

   On Windows, you can also install Switchyard from PowerShell with WinGet.

   ```powershell
   winget install sbdeals.Switchyard
   ```

   If WinGet can't find the package, use the Windows installer above.
2. **Run it.** You may see a warning on first launch.
   - **Windows:** If SmartScreen appears, click **More info → Run anyway**.
   - **macOS 15 (Sequoia) and later:** the old right-click → Open bypass no
     longer works. Try to open the app once (it will be blocked), then go to
     **System Settings → Privacy & Security**, scroll down, and click
     **Open Anyway**.
   - **macOS 14 and earlier:** right-click the app → **Open** → **Open**.

   See the [desktop release guide](desktop/README.md#releasing) for details
   on code signing and notarization.
3. **First run only:** if Docker Desktop isn't installed, a setup wizard offers
   to download and install it for you. Click **Install Docker Desktop for
   me**, approve the administrator prompt, and wait. (Docker is the engine
   Switchyard runs your apps in; it's the one thing that can't be bundled. If
   Windows asks to restart, restart and open Switchyard again; it picks up
   where it left off.)
4. **Wait for the progress screen** to tick through engine → services →
   dashboard. The first run downloads container images (a few minutes on
   ordinary broadband); every run after that takes seconds.
5. **That's it.** The window becomes your dashboard, already signed in. Deploy
   your first app from the canvas: one-click databases, Docker images, Git
   repos, or one of the more than 850 ready-made apps.

Day to day it lives in the system tray: open the dashboard, stop/start the
control plane, reset control-plane data, launch at login (on by default, so
it's always warm), and auto-update. Closing the window keeps everything
running; "Quit" does too.

**Stop control plane** removes the Dokploy services, Switchyard dashboard,
metrics service, and ingress containers; it keeps data volumes. Deployed
apps, Compose stacks, and databases keep running, though their URLs may stop
working without ingress. Start the control plane again to manage them.

**Reset control plane…** also deletes the control-plane volumes, secrets,
Dokploy project/deployment metadata, admin account, and metrics history, then
reinstalls the control plane. It does **not** remove deployed workloads or
their volumes: they can keep running but become orphaned from the new
Dokploy install. For a clean install, remove workloads through Dokploy before
resetting. The shared network is kept if it still has attached workloads.

Ownership-aware workload/orphan cleanup is a follow-up: generic Compose/Swarm
labels and a shared network do not establish ownership of every workload and
volume. Until that is implemented, stop/reset target only the provisioner's
reserved control-plane names. The CLI's `down` / `down --purge` have the same
control-plane-only scope.

> **Docker Desktop VM resets:** named volumes survive container recreation,
> Switchyard/Dokploy upgrades, and Docker Desktop restarts. VM disk recreation
> preserves them only if Docker keeps the volume data. If the VM's
> `/etc/dokploy` config tree is lost but Dokploy's database and volumes survive,
> the next launch (or `switchyard up`) can redeploy affected stacks.
> Dashboard templates use named volumes for recognized database data binds.
>
> **Named-volume persistence is not a backup.** Docker Desktop's "Reset to
> factory defaults", "Clean / Purge data", and uninstalling Docker Desktop
> delete containers, images, and volumes; Switchyard cannot restore deleted
> data. Back up first using
> [Docker's backup/restore guide](https://docs.docker.com/desktop/settings-and-maintenance/backup-and-restore/)
> and [Dokploy database backups](https://docs.dokploy.com/docs/core/databases/backups).

Source lives in [`desktop/`](desktop/). It drives the exact same converge
logic as the CLI below, so the app and `switchyard up` can be used
interchangeably on the same machine.

### Linux (server or desktop)

Prerequisites: a 64-bit distro and `curl`. Docker and Node.js are installed
automatically if missing:

```bash
curl -fsSL https://raw.githubusercontent.com/sbdeals/switchyard/main/install.sh | bash
```

Already have Node 20+ and Docker? Skip the bootstrap:

```bash
sudo npx switchyard-cli up
```

**On a rented server**, the dashboard isn't open to the internet. Run this on
your own computer, leave it running, and open http://localhost:3001 there:

```bash
ssh -L 3001:127.0.0.1:3001 you@your-server
```

### Windows 11 (and macOS)

Prerequisites:

1. **Docker Desktop** installed and running (WSL2 backend on Windows).
2. **Node.js 20+** (`node --version`).

Then:

```bash
npx switchyard-cli up
```

On these machines, web apps you deploy don't get a link that opens properly yet
([#170](https://github.com/sbdeals/Switchyard/issues/170)).

### What you get

Every path stands up Dokploy, creates the admin account for you (the CLI asks
in the terminal; the desktop app generates one and signs you in, with no
browser round-trip and no env files either way), and runs the Switchyard
dashboard as a managed container on http://127.0.0.1:3001. The CLI
additionally offers to set up Claude Code:

| Piece | Where |
|---|---|
| Switchyard dashboard | http://127.0.0.1:3001 (per-user Dokploy login) |
| Dokploy | http://localhost:3000 (Linux default) |
| Traefik ingress | ports 80/443, on Linux |

Re-running `up` is safe: it converges, and upgrades when a newer version is
out. Settings are changed *after* setup with
`switchyard config set <key> <value>`. Full reference: [docs/cli.md](docs/cli.md).

Commands written as `switchyard …` work after `npm install -g switchyard-cli`.
Without installing it, put `npx switchyard-cli@latest` where it says `switchyard`.
On Linux, put `sudo` in front of commands that change the install.

The CLI and desktop app keep the dashboard's own files in the `switchyard-data`
Docker volume, mounted at `/app/data`, across upgrades and container
replacements. `switchyard down` keeps it; `switchyard down --purge` deletes it,
including any dashboard backups. On Linux, `switchyard up` can't undo a
`switchyard down` yet, so read
[starting again](docs/cli.md#starting-again-after-down-on-linux) first.

Deploy a local directory with `switchyard deploy` (the Railway `up`
equivalent), or `switchyard deploy ./my-app --service web --project demos`.
Add `--detach` to return after queuing. `switchyard up` still starts the
platform. See [deploy options and build requirements](docs/cli.md#deploy-a-directory).

Run `switchyard link --project demos --service web` once to remember an
existing app for this directory, then use `switchyard deploy` without target
flags. Add `.switchyard/` to `.gitignore`. Deploy excludes `.env` and `.env.*`
files by default (except `.env.example`) and prints their paths; use
`--include-env` to opt in, subject to your ignore rules.

Manage the linked app with `switchyard variables`,
`switchyard variables set KEY=VALUE`, and `switchyard variables unset KEY`.
Values are masked unless you pass `--reveal` to list them. Edits preserve
other variables and comments; add `--deploy` to queue a deployment immediately,
or redeploy later. See [linking](docs/cli.md#link-a-directory) and
[variables](docs/cli.md#manage-application-variables).

> The npm package is **`switchyard-cli`** (the bare npm name `switchyard` is an
> unrelated squatted package; don't `npx switchyard`).

> Pin Traefik at v3.5+. Traefik v3.1.x's docker/swarm providers speak Docker API
> 1.24, which Docker engines ≥ 29 reject, so routes silently never load.

**Manual / contributor path**: `make up` on Linux plus the dev-mode dashboard
(`npm run dev`); see [docs/getting-started.md](docs/getting-started.md).
Other targets include `make down` (`PURGE=1` wipes data), `make claude` (launch
Claude Code here), `make codex` (launch OpenAI Codex) and `make doctor` (check prerequisites).

### Connect an AI agent with MCP

Choose **More tools → Connect AI agent** in Workspace or **Connect AI agent**
in the desktop tray. **Scoped access** generates a command for a specific
project and environment. The default viewer grant expires after 24 hours.
An operator can also start and stop services by ID. See the
[team setup](mcp/README.md#share-one-project) for Codex, Claude Code and Cursor.

For read-only inspection of all projects in **your own**
[configured account](mcp/README.md#connect-with-the-switchyard-cli), run

```sh
npm install -g switchyard-cli @openai/codex
codex mcp add switchyard -- switchyard mcp serve --read-only
switchyard codex
```

Check `/mcp`, then ask the agent to call `get_access` and `list_projects`.
The existing `switchyard mcp --client` installer configures full account
access, including deployment and deletion. Reserve it for trusted agents.

## Switchyard at a glance

- **Unified canvas** shows databases, applications and Compose stacks as
  draggable React Flow nodes. See service roles, references and inferred
  connections. Use **Flow & Health** to trace dependencies and investigate
  warnings. The canvas includes a left-to-right layout, a minimap in Pro and
  saved positions per browser. Grid and per-project views are also available.
- **[Service Overview](docs/dashboard-guide.md#service-connections)** puts the
  service between its inputs and outputs. Wires follow as you drag nodes.
  Pan or zoom and press `0` to fit. For apps and Compose, use a role-specific
  link like **Open API** or jump to Networking with **Add domain / Expose URL**.
- **[AI model nodes](docs/ai-nodes.md)** connect applications and Compose
  services to local, tailnet or hosted models. In **Add AI Node**, choose
  cloud or self-hosted, then a provider or runtime. Check latency,
  pick a discovered model and review the variables before saving them for deployment.
- **App catalog** includes curated Switchyard templates for business and home
  alongside the Dokploy community catalog. To design your own stack, open
  **[Build with Blueprint](docs/blueprints.md)** and review the plan before deploying.
- **Databases** (Postgres, MySQL, MariaDB, MongoDB, Redis): one-click deploy,
  connection strings, env editor, resource/version/port settings, and
  **backups** (S3 destinations, cron schedules, back-up-now, restore).
- **Applications**: deploy from a Docker image, a public Git repo, or a
  **private repo via the GitHub App**; browse and one-click deploy Dokploy's
  **template catalog** (more than 850 apps: Supabase, n8n, Grafana, WordPress, ...);
  configurable **builds** (Nixpacks / Dockerfile / Railpack / Static /
  buildpacks, start command, private registry); public URLs on deploy;
  **custom domains** with edit/delete + auto-SSL; variables; **cron
  schedules**; deployment history with **rollback** and per-app
  **push-to-deploy webhooks**.
- **Compose stacks**: full parity with apps. In-app YAML editor, variables,
  domains (routed per compose service), deploy history, volumes, metrics,
  logs, console.
- **Per-service drawer**: Overview (public URL + private-DNS hostname +
  lifecycle), Variables, **Deploy** (replicas, restart policy, healthcheck),
  Build, **Networking** (domains and published ports), Deploys, Schedules,
  Volumes, **Metrics** (CPU/memory, live +
  history), Logs, **Console** (run commands inside the container), Settings
  (app redirects and Basic auth, limits + reservations, danger zone).
- **[Replay](docs/astra-creation.md)** lets you rewind an incident, compare
  replica health and resource peaks, trace possible effects on connected
  services, and rehearse an outage safely. Open **Replay → Try example** to
  investigate a fictional shop, even on an empty installation.
- **Live logs & metrics**: straight from the Docker Engine API, plus
  **persisted metric history** and **crash-loop alerts** through Dokploy's
  notification channels.
- **Projects & environments**: create, rename, delete from the dashboard.
  Projects with two or more environments also offer **Compare environments**:
  match services by name and inspect images, sources/branches, build types,
  replicas, domain counts, and variable keys added/removed/changed from A to B.
  Comparison responses omit variable values until explicitly revealed, with
  access checked again on each reveal. The comparison reads saved configuration
  (including compose service images/replicas and the Variables block), not
  running containers or interpolated values. It is strictly read-only;
  sync/apply is a possible follow-up to comparison and environment duplication.
- **Login required**: users sign in at `/login` with their Dokploy account
  (sign-up supported); every route, Server Action, and log/metric stream is
  gated.
- **MCP server** (`mcp/`) lets Codex, Claude Code and Cursor inspect services,
  deployment history and topology. Full access can deploy Docker images,
  Git repos and Compose stacks, provision databases,
  manage environment variables and domains, and read logs and metrics.
  Use `plan_blueprint` to preview a stack and `apply_blueprint` to create it.
  [`.mcp.json`](.mcp.json) registers the server for `make claude`.

> **Security note:** the dashboard requires a Dokploy login, but a login gate
> is not TLS. What a login can do depends on the role that person has in
> Dokploy. The first account can do everything. Keep the dashboard on localhost
> (the default) or put an HTTPS proxy in front before `--expose`.

## Documentation

| Doc | What's inside |
|---|---|
| [CLI reference](docs/cli.md) | `switchyard up/config/status/...`: the one-command install, every flag, config keys, migration notes |
| [Getting started](docs/getting-started.md) | The fast path on all platforms, plus the manual installs (Linux `make up`, Windows Docker Desktop) and the verification checklist |
| [Dashboard guide](docs/dashboard-guide.md) | First run, Simple and Pro, keyboard shortcuts and the interactive service diagram |
| [AI model nodes](docs/ai-nodes.md) | Compare hardware and privacy goals, connect a model and wire it to a service |
| [Platform guide](docs/PLATFORM.md) | Set up automations, publish sites, review health, schedule backups and choose a stack |
| [Blueprints](docs/blueprints.md) | Describe a stack, review its wiring and deploy it from the dashboard, CLI or MCP |
| [Architecture](docs/architecture.md) | The BFF design, data model, live logs and metrics, canvas internals |
| [Launch tooling](docs/launch-tooling.md) | Every make target and script, and why they exist |
| [Troubleshooting](docs/troubleshooting.md) | Symptom → cause → fix, for both platforms |
| [Licensing notes](docs/licensing-notes.md) | How Switchyard relates to Dokploy's dual license, and what to re-check on Dokploy upgrades |

## Repo layout

```
install.sh             # curl-able bootstrap: Docker + Node if missing, then `npx switchyard-cli up`
cli/                   # the switchyard CLI (npm: switchyard-cli): up/status/down/config/doctor/...
Makefile               # up / status / down / claude / codex / doctor
scripts/               # bash launch tooling (Linux hosts; also bundled inside the npm package)
  lib.sh               #   shared helpers: dockerd, mirror, advertise addr, waits
  dokploy-up.sh        #   install + launch Dokploy (idempotent)
  dokploy-status.sh    #   stack status + dashboard URL
  dokploy-down.sh      #   stop the stack (--purge to wipe data)
  claude-up.sh         #   launch Claude Code in this repo
  codex-up.sh          #   launch OpenAI Codex in this repo
  doctor.sh            #   prerequisite / environment check
  local-ingress.sh     #   opt-in Traefik ingress for Docker Desktop (HTTP-only demo)
dashboard/             # Switchyard dashboard (Next.js 16 + TypeScript + Tailwind v4) + Dockerfile
mcp/                   # Dokploy tools for Codex, Claude Code (.mcp.json) and Cursor
docs/                  # documentation (see table above) + screenshots
```

## Environment notes

The launch scripts encode two workarounds that stock installers miss on
sandboxed hosts: a Docker Hub pull-through mirror (rate-limited shared egress
IPs) and `--endpoint-mode dnsrr` on every Swarm service (kernels without IPVS
can't route service VIPs). Details and symptoms live in
[docs/launch-tooling.md](docs/launch-tooling.md) and
[docs/troubleshooting.md](docs/troubleshooting.md).

## Roadmap

- [x] Install and launch Dokploy on this host
- [x] One-command launch for Dokploy and Claude Code
- [x] Railway-style dashboard on top of the Dokploy API: databases,
      applications, compose, projects, canvas, live logs/metrics
- [x] One-command install for the whole stack (`curl … | bash` /
      `npx switchyard-cli up`): terminal-guided admin setup, dashboard as a
      managed container, post-setup `switchyard config`
- [x] Dashboard auth: per-user Dokploy login gating every route and stream
- [x] Push-to-deploy webhooks and image-snapshot rollback in the Deploys tab
- [x] Backups: S3 destinations, schedules, manual runs, restore
- [x] Observability persistence (switchyard-metrics Postgres) + crash-loop
      alerts via Dokploy notifications
- [x] MCP server so Claude Code drives Dokploy directly (`mcp/`, `.mcp.json`)
- [x] Private-repo deploys via the Dokploy **GitHub App**
- [x] Dokploy **template catalog** under Add app (New service in Pro)
- [x] **Build config**, **cron schedules**, and **volume mounts** per service
- [x] **Custom-domain management** + opt-in local ingress for Docker Desktop
      (HTTP only, Traefik v3.6.7)
- [x] Service drawer with **Networking** (domains and ports), HTTP settings,
      **Deploy** (replicas/restart/healthcheck), **Console** (in-container
      commands), full **compose parity** (variables/domains/deploys/metrics)
- [ ] HTTP metrics (traffic / requests / error rate / latency percentiles)
      from Traefik
- [x] Per-deployment build logs in the dashboard
- [ ] TLS for the dashboard itself (today: localhost default / HTTPS proxy for
      exposure); real Let's Encrypt custom domains need a Linux host on 80/443

## License

[MIT](LICENSE) — free for any use.

SignPath Foundation signs the Windows builds under their free open-source
program.

## Disclosure

Switchyard is not affiliated with, sponsored by, or endorsed by Railway Corp. 'Railway' is a trademark of its owner, used only for comparison.

