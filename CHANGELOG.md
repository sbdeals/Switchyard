# Changelog

What is new in each version, for the people who use it. The text of a version
also opens its page under [Releases](https://github.com/sbdeals/switchyard/releases),
where older versions are described too.

## Unreleased

- Check a folder locally with `switchyard deploy --check`. A folder with a
  root `index.html` and only supported public assets can deploy as a static site.
- Discover and test local models, approved subscription CLIs and compatible
  servers. Load GGUF files with llama.cpp, choose a workspace default and
  pin a different model to a project.
- Pair Linux, Windows and macOS computers in [Devices](docs/devices.md).
  Approve a fingerprint, assign projects and choose a permanent or temporary
  membership. Share AI or Docker capacity, delegate work and drain to a standby.
- Move a Devices app between approved Docker hosts with the same dashboard
  link and encrypted `/data` checkpoints. Standbys restore the last committed
  files and embedded databases after a disconnect. The CLI and MCP can
  move, resume and send requests to these apps.
- Standard installs automatically recheck project access while detached
  workers and agents are active. Expiry and revocation remain independent.
- The desktop app identifies Colima and OrbStack by name. A working local
  ingress no longer triggers the warning about disabled app links.
- Invite a viewer or operator to one project's jobs. Review activity and
  revoke access independently of compute membership. Use the same permissions
  through the CLI and scoped MCP tools.
- On macOS, `switchyard up` publishes Dokploy in host mode on Colima and
  keeps the existing port during upgrades. Windows keeps Swarm ingress.
  Explicit Docker engine choices take precedence over automatic discovery.
  Workers with a separate home can use `join --allow-apps --docker-socket`.
- Get a [local HTTP link](docs/cli.md#local-ingress-demo-domain-routing)
  on desktop. After the first deploy, start `switchyard local-ingress up`
  and use `deploy --domain`. The CLI checks the app before printing a
  ready link. The dashboard skips disabled links and shows public HTTPS
  routes first for remote viewers.
- AI connection tests accept valid text that hits the short token limit.
  Regular jobs, Workbench and workflow drafts still require complete replies.
- Cancelled refreshes and denied role lookups no longer trigger a false
  session expiry notice. Next.js development assets load on numeric loopback.
  Wire Bus accepts macOS system aliases for temporary directories while
  continuing to reject symlinks within storage paths.

## 1.2.0

- Give a teammate or AI agent access to one project or environment. Open
  **Connect AI agent** in the dashboard to choose a role and an expiry.
  Viewer access lasts 24 hours by default. Revoke a grant at any time.
- Viewers can inspect service details, deployment history, variable names
  and environment health. Operators can also start and stop existing
  services by exact ID. Both roles exclude logs, Docker and configuration changes.
- Use `switchyard mcp serve --read-only` to inspect your configured account
  locally. Existing owner connections keep full access. The desktop tray
  now flags full access before you copy an owner command.
- Install `switchyard-cli@1.2.0` to use the new MCP commands. Follow the
  [connection guide](https://github.com/sbdeals/Switchyard/blob/v1.2.0/mcp/README.md)
  to set up the local gateway, connect a client and check its permissions.

## 1.1.0

- Desktop now waits for a working Docker Swarm manager before setting up
  Dokploy. If a certificate has expired, startup stops before changing your
  settings and explains [how to protect your data](desktop/README.md#docker-swarm-startup).
- After restoring Docker, you can [start Desktop in recovery mode](desktop/README.md#start-without-automatic-app-repairs)
  to check the dashboard before allowing automatic repairs of Compose apps.
- Updating Desktop no longer sends status messages to a closed window.
  **Check for updates** reports download failures and shares a single restart
  prompt with background checks.
- Start in **Simple** or switch to **Pro** for the full toolbar. Five navigation
  groups keep common tasks in reach. Open **More tools** with Cmd+K or Ctrl+K
  to find a page, a service tab or the three-step **Getting started** guide.
  Short transitions respect your device's reduced-motion setting.
- In **Overview**, open a site's configured URL or choose **Add domain / Expose URL**
  to jump to Networking. Trace inputs and outputs around the selected service.
  Drag nodes, pan the background, zoom from 45% to 220% or press `0` to fit.
- Compare 17 [Local AI models and tools](docs/ai-nodes.md) by hardware and
  privacy goal. **Add AI Node** walks through hosted or self-hosted setup one
  choice at a time. Check provider claims before sharing data.
- In **Website**, pick a project, open a site and record a shared access plan
  for your teams. Each website still enforces visitor sign-in and permissions.
- Use **Automations → Agents** to check connections and draft a workflow with
  Claude Code, OpenAI Codex or a saved local or hosted provider. You can also
  copy the prompt and bring back a draft for review.
- In **Backups**, compare **Back up Everything** and **Back up Data only** under
  **What does this store?** Each schedule copies one database or volume.
  Everything needs [extra setup](docs/BACKUP_STORAGE.md) for other files and settings.

## 1.0.0

- Follow typed connections on the service canvas, check local AI nodes and
  investigate incidents under **Services → Replay**. Try the example without
  connecting a live workload.
- Review proposed changes in Agent Workbench. The same scoped project graph
  is available to Codex through the MCP server.
- Inspect message delivery in Wire Bus and retry failed deliveries. Private
  and restricted PII workloads stay on local workers.
- Preview blueprints in the dashboard, CLI or MCP. The [runnable kits](kits/README.md)
  include a document tracker and a home automation bridge.
- Open Workflows, Publisher, Ops, Backups and Stacks from the shared navigation.
  Review [storage and scheduling requirements](docs/PLATFORM.md) before enabling jobs.

## 0.5.0

- Build workflows with schedules, signed deliveries, local AI and dry runs.
- Publish connected websites, check domains, preview releases and roll back.
- Review service health in plain English and preview recovery actions.
- Schedule encrypted backups, check restore plans and rotate managed signing
  keys. The CLI also supports `switchyard backup` and `switchyard dr`.
- Choose from ten business and home stacks with setup guides and Compose files.

Read the [platform guide](docs/PLATFORM.md) before enabling schedules.
Persistent state needs PostgreSQL and a stable dashboard secret. Backups also
need [approved exporters and a separate encryption key](docs/BACKUP_STORAGE.md).

## 0.3.0

**New installs work again.** Since its version 0.31.5 (November 30, 2026),
Dokploy wants stronger passwords than Switchyard 0.2.0 made up, so new installs
stopped at "registration was rejected".

### Updating from 0.2.0

- Run `sudo npx switchyard-cli@latest up` (on Windows and macOS without `sudo`).
  The Windows app updates itself. On a Mac, download the new version and replace
  the app.
- The same command finishes an install that stopped at the password. Do that
  right away on a server that can be reached from the internet, or remove the
  install with `sudo npx switchyard-cli@latest down --purge`.
- On Linux, the links of your apps don't answer for a few seconds while the
  update restarts Traefik.
- On Linux, Switchyard now records the visits to your apps, so that the dashboard
  can show them: the time, the full address and the visitor's IP address. It keeps
  about 20 MB. `sudo npx switchyard-cli@latest up --no-http-logs` stops that.
- The dashboard's built-in chat has been removed. The update leaves any saved
  key in place. Claude Code still works with Switchyard.
- An app that answers "Bad Gateway" may have a link to the wrong port: open it in
  the dashboard and click "Use port …".
- If you changed a PostgreSQL database from version 18 to an older one in the
  dashboard, make a backup of it now. What was written since then isn't on the
  database's volume, so it's gone after the next restart. The dashboard doesn't
  offer this change any more.
- Scripts that run `switchyard down` on Linux need `--yes`, because it asks now.

### New

- Click a deployment to see its build log, what the app prints, and the requests
  it gets.
- A click on Stop or Deploy shows at once, and a service's panel stays up to date
  while it's open.
- Variables can use the values of a database, such as
  `${{Postgres.DATABASE_URL}}`. A bar shows how many changes aren't deployed yet.
- When the address of the server changes, one click repairs the links.
- New apps from a public Git repository are built with its Dockerfile, if there is
  one.
- `switchyard deploy` gives a new app a public link and shows the build log.
  `--no-domain` leaves the link out. Commands that only talk to Dokploy need no
  `sudo` and stay signed in.
- An app from a Docker image gets a link to the port of its web page.
- `--dokploy-port` also moves Dokploy on a server where it already runs.

### Better

- Installing waits while a new server still installs its own updates, notices
  ports in use before it starts, and says what is wrong when it stops.
- Signing in waits for its turn when Dokploy allows no more attempts, and a
  password that works is never replaced by one that doesn't.
- `switchyard up --force` keeps stored variables readable and two-factor codes
  working.
- Passwords and tokens are hidden in more places in the logs of a deployment.
- A copy of a service or an environment keeps its mounted files.
- Saving variables keeps what somebody else, or Claude, changed in the meantime.
  If a Compose file was changed, Switchyard tells you instead of replacing it.
- Variables with quotes or backslashes reach the app as you type them. A value
  saved with 0.2.0 may show extra backslashes now. The app already gets those, so
  correct the value once.
- The trash icon of an environment works again: it deletes the services in it
  too.
- A database's external port can be opened and closed again, and an app's notes
  and a stack's mounts are shown again.
- A newer version of a MySQL, MariaDB, MongoDB or Redis database runs as soon as
  you save it. Before, it waited for the next deployment. If it can't open the
  database's data, the old version runs again, and you're told. Older versions
  aren't offered any more, because they can't open it.
- Closing the page during a restart no longer leaves the service stopped.
- An app with several replicas gets all of them back when you restart it. Before,
  only one ran until the next deployment.
- An app can't be set to 0 replicas any more, which blocked every deployment for
  ten minutes. Use Stop.
- `switchyard up --force` also brings the dashboard back after `make down`, or
  after this computer left the Swarm.
- An app with a published port can be deployed again while it runs. It's away for
  a few seconds each time, because only one version can have the port.
- An install that was cut off no longer stays without Traefik, which serves your
  sites. The next `switchyard up` or `make up` starts it. Before, `up` said
  "Ready" although no site could be reached.
- The desktop app signs in again itself when your session has ended. Before, it
  asked for a password that it had made itself and never shown you.
- Right after a restart of the server or the computer, `switchyard up` and the
  desktop app wait until the dashboard reaches Dokploy. Before, they could stop
  with an error.
- After saving, the page no longer asks "Discard unsaved changes?". In an app's
  **Build** tab, the first click on **Save changes** counts.
- Right after saving or refreshing, you can switch tabs or close the panel.
  Before, quick clicks there could freeze the page. Saving is also faster.
- **Refresh** no longer throws away unsaved text when Dokploy can't be reached.
  The browser asks first.
- An open form shows what somebody else, or Claude, has changed in the meantime,
  and keeps what you have typed. Before, it kept the old values, and saving put
  them back.
- The desktop app asks before you lose unsaved changes by quitting it or by
  installing an update. Before, quitting did nothing then, and an update could
  discard them.
- The map is laid out from left to right.

Accounts with two-factor sign-in still can't be used to sign in to Switchyard.
