# The `switchyard` CLI

`switchyard-cli` (npm) is the one-command installer and manager for the whole
stack. Its command is called `switchyard`. It can also launch OpenAI Codex
and Claude Code and connect MCP clients to Dokploy.

> **npm naming note:** the package is `switchyard-cli` — the bare name
> `switchyard` on npm is an unrelated, abandoned package. Never run
> `npx switchyard`; it resolves to the wrong thing.

## Install

Fresh Linux server (installs Docker and Node.js if missing, then runs `up`):

```bash
curl -fsSL https://raw.githubusercontent.com/sbdeals/switchyard/main/install.sh | bash
```

On Windows 11 or macOS, start a Docker engine with **Swarm support**.
Run this command with Node 20 or newer.

```bash
npx switchyard-cli up
```

On macOS, `up` can use Docker Desktop, [OrbStack](https://orbstack.dev)
or [Colima](https://github.com/abiosoft/colima). Colima needs a Docker CLI
on your PATH. When the default engine is unavailable, Switchyard can try
OrbStack's socket and bundled CLI, then Colima's default socket.

To choose a specific engine, set `DOCKER_CONTEXT` or `DOCKER_HOST` in
your shell. An explicit selection prevents fallback to another daemon.
Docker gives `DOCKER_CONTEXT` precedence if both are set. For example,
use the following for Colima's default profile, keeping the same shell
for later commands.

```bash
export DOCKER_CONTEXT=colima
docker context inspect --format '{{.Name}} {{.Endpoints.docker.Host}}'
npx switchyard-cli up
```

The commands on this page are written as `switchyard …`. That works after
`npm install -g switchyard-cli`. Without installing it, put
`npx switchyard-cli@latest` where it says `switchyard`.

Flags after the curl form reach `up` too:

```bash
curl -fsSL .../install.sh | bash -s -- --headless --email you@example.com
```

## What `up` does

1. **Checks prerequisites** — Docker CLI and daemon (on Linux it can start
   `dockerd` itself, via the repo's launch scripts; on macOS any Swarm-capable
   engine works — Docker Desktop, OrbStack, or Colima).
2. **Detects existing installs and port conflicts** — an already-deployed
   `dokploy` service has its published port *adopted* into the config; busy
   ports get an interactive suggestion or a `--dokploy-port`/`--dashboard-port`
   hint. On Linux, a new install needs ports 80, 443 and 3000 to be free, because
   Dokploy's installer stops otherwise.
3. **Stands up Dokploy** (idempotent):
   - *Linux*: runs the repo's `scripts/dokploy-up.sh` under sudo — same code
     path as `make up`, including the no-systemd, registry-mirror, and dnsrr
     workarounds.
   - *Windows and macOS* use Swarm, an overlay network, secrets and a
     pre-created `/etc/dokploy` in the VM. Dokploy publishes in ingress
     mode on Windows, Docker Desktop for Mac and OrbStack. With a Colima
     socket, `up` uses host mode and can migrate a single matching ingress
     binding in place, preserving the port. It leaves a closed port closed
     and stops on ambiguous bindings. See [macOS verification](macos-verification.md).
4. **Creates the Dokploy admin from the terminal** — prompts for email and
   password (or generates one). Dokploy wants at least 8 characters, including
   a capital letter, a small letter, a number and a special character. Registers via
   `POST /api/auth/sign-up/email`, and verifies by signing in. If the install
   already has an admin, it asks for those credentials instead and validates
   them. Nothing to copy into env files.
5. **Switches on HTTP request logs** — Traefik records each visit to your sites,
   so that the dashboard can show them: the time, the full address and the
   visitor's IP address. It keeps about 20 MB in
   `/etc/dokploy/traefik/dynamic/switchyard-access`. When this is switched on or
   off, Traefik restarts once, and your sites can't be reached for a moment.
   If Traefik doesn't stay up with these settings, `up` puts the old ones back,
   leaves the logs off and says so.
   Without a running Traefik, as on Windows and macOS, nothing is recorded yet,
   and `up` says that too.
   `--no-http-logs` stops the recording. See [network-logs.md](network-logs.md).
6. **Runs the dashboard as a managed container** —
   `ghcr.io/sbdeals/switchyard`, attached to `dokploy-network` (it reaches
   Dokploy at `http://dokploy:3000` by service DNS; for the auth Origin header
   the dashboard probes both that URL and the host-facing
   `DOKPLOY_ORIGIN=http://localhost:<port>`, since which one Dokploy trusts
   changed across Dokploy versions), Docker socket mounted for live
   logs/metrics,
   `--restart unless-stopped`, published on **127.0.0.1**:3001 by default.
   Then verifies `/api/health?deep=1` — a full container → Dokploy sign-in —
   before declaring success.
7. **Offers Claude Code** — installs `@anthropic-ai/claude-code` globally if
   missing; `switchyard claude` launches it (its own first run signs you in).
8. **Checks managed Traefik on Linux** when enabled. On desktop systems
   use [local ingress](#local-ingress-demo-domain-routing) for HTTP app links.

Re-running `up` converges: same config → no-op; changed config or a newer CLI
version → the container is recreated (that's also the upgrade path:
`npx switchyard-cli@latest up`). With an image tag of your own (`--tag` or
`imageTag`), the dashboard stays on that image. If it's older than the CLI, `up`
says so. `switchyard config set imageTag ""` replaces it with the CLI's version.

On Linux, every `up` refreshes the host IPv4 used for automatic app URLs.
An explicit `--host-ip` or `config set hostIp` override wins; the existing
`ADVERTISE_ADDR` environment override is also honored. Otherwise cloud
metadata (GCP, AWS IMDSv2, then Azure, with short timeouts) is tried before
the existing host-interface detection. The detected address is saved and
passed to the dashboard as `SWITCHYARD_HOST_IP`. An unchanged address leaves
the container's config hash unchanged; failed detection retains the last
known address. Existing domains change only after you click **Update N auto
URLs** in the dashboard. See [ephemeral-IP hosts](#ephemeral-ip-hosts).

A private address, such as `10.0.0.5` or `192.168.1.20`, never replaces a
public one: neither the saved address nor the public one that Dokploy found when
its admin account was created. So on a server behind a router, app URLs use the
public address. To get URLs that only work in your own network, see
[troubleshooting](troubleshooting.md#app-links-dont-open-on-a-server-behind-a-router).

The CLI mounts the named Docker volume `switchyard-data` at `/app/data`. Files
the dashboard writes there (how each app's builder was chosen, what each app was
last deployed with, and any dashboard backups) survive container replacements.
The desktop app calls the same launcher and inherits this storage.

The dashboard uses the parent directory of
`SWITCHYARD_AGENT_KEY_FILE=/app/data/agent-key.json` to locate its data.
Starting the dashboard leaves any key saved by the former built-in chat untouched.

## Commands

| Command | What it does |
|---|---|
| `switchyard up` | Install/converge/upgrade the whole stack (idempotent) |
| `switchyard deploy [path]` | Upload and deploy a local directory to Dokploy (see flags below) |
| `switchyard backup schedules` | List backup schedules, retention and last result |
| `switchyard backup rotations` | Inspect managed key rotation stages |
| `switchyard backup pitr --dry-run < manifest.json` | Check restore readiness without changing data. The [backup commands](PLATFORM.md#backups-and-recovery) also accept `dr` in place of `backup` |
| `switchyard blueprint` | [Validate, plan and apply a blueprint](blueprints.md#cli) from a file or description |
| `switchyard link` | Remember an existing project, environment, and application for this directory |
| `switchyard variables [list\|set\|unset]` | List or edit application variables (values are masked by default) |
| `switchyard status` | Services, container health, URLs, config path |
| `switchyard down` | Stop the control plane and remove the Switchyard container; deployed workloads keep running and volumes survive, including `switchyard-data`. On Linux, read [starting again](#starting-again-after-down-on-linux) first |
| `switchyard down --purge` | Also delete control-plane data, stored admin credentials, and the dashboard's own files and backups in `switchyard-data`; deployed workloads and their volumes remain orphaned |
| `switchyard config list \| get <k> \| set <k> <v>` | Read/change persisted settings; `set` recreates the container |
| `switchyard local-ingress up \| down` | Opt-in demo Traefik on alternate ports so domains route locally over **HTTP** (see below) |
| `switchyard doctor` | Read-only prerequisite + health check |
| `switchyard logs [switchyard\|dokploy] [-f]` | Tail the dashboard container or the Dokploy service logs |
| `switchyard open` | Open the dashboard in a browser |
| `switchyard claude [args...]` | Launch Claude Code (installs it first if needed) |
| `switchyard codex [args...]` | Launch OpenAI Codex in the current directory |
| `switchyard mcp --client codex\|claude\|cursor [--dry-run]` | Register full account access with one client |
| `switchyard mcp serve [--read-only]` | Local stdio with the configured account. Use `--read-only` to exclude writes, logs and Docker |
| `switchyard mcp grant --name NAME --project ID [--environment ID] [--role viewer\|operator] [--ttl-hours N]` | Print a new token once. Defaults to viewer for 24 hours |
| `switchyard mcp grants` / `switchyard mcp revoke --id ID` | Review grants or invalidate a token |
| `switchyard mcp gateway [--port 3741]` | Run the owner’s loopback MCP gateway |
| `switchyard mcp connect [--url http://127.0.0.1:3741/mcp]` | Connect a stdio client using only its `SWITCHYARD_MCP_TOKEN` |

`down --purge` verifies that `switchyard-data` was removed and reports a failure
if Docker cannot remove it (for example, another container still uses it).
Plain `down` preserves the volume for the next `up`.

### Connect an MCP client

For collaborators or agents on separate accounts, follow the
[scoped setup](../mcp/README.md#share-one-project). For read-only access to
your own projects in Codex, run
`codex mcp add switchyard -- switchyard mcp serve --read-only`.

The following setup gives an agent full access to the configured account.
Install `switchyard-cli` globally so the client can find `switchyard` on its
`PATH`. Use your own account, without `sudo`. The server reads the
[Switchyard user config](#configuration) at startup. On Linux the host's
root credentials stay separate. Set the Dokploy endpoint, email and password
in your own config if needed. Use `switchyard config set adminPassword --no-restart`
for a masked prompt.

```sh
switchyard mcp --client codex --dry-run
switchyard mcp --client codex
switchyard codex
```

`switchyard codex` checks `codex --version` and offers to install
`@openai/codex` in a terminal. For noninteractive use, install it first with
`npm install -g @openai/codex`. Codex handles sign-in. Pass flags directly,
or use `switchyard codex -- --help` to see Codex's own help.

| Client | File updated by `switchyard mcp --client …` |
|---|---|
| `codex` | `~/.codex/config.toml` or `$CODEX_HOME/config.toml` |
| `claude` | `.mcp.json` in the current project directory |
| `cursor` | `~/.cursor/mcp.json` |

Setup updates the Switchyard command and arguments. It preserves other
servers, environment settings and approval rules. `--dry-run` (also `--print`)
shows a credential-free example without writing. For a new registration,
the equivalent [native Codex command](https://developers.openai.com/codex/mcp/)
is `codex mcp add switchyard -- switchyard mcp serve`. Check `codex mcp list`
or restart Codex and use `/mcp`.

Only grant access to trusted clients. Tools can read service logs and
remove services. The [MCP guide](../mcp/README.md) covers TOML, standalone
builds and limits on Docker access with remote endpoints.

### Starting again after `down` on Linux

On Windows and macOS, `switchyard up` starts everything again after a plain
`down`. On Linux it can't do that yet, so `down` says so and asks first. Without
a terminal it needs `--yes`.

After a `down` on Linux, `switchyard up` stops when it finds Dokploy's old data.
You then have two ways on:

- `switchyard up --force` installs Dokploy again on top of that data. Your
  account, projects and settings come back, and stored data is kept. Then deploy
  every app and database again: databases and apps from an image, Git or a folder
  have stopped. Compose stacks, such as catalog apps, keep running, but their
  links don't work until then.
- `switchyard down --purge` deletes Dokploy's data for a fresh start. The next
  `up` also removes databases and apps from an image, Git or a folder that are
  still running. Compose stacks keep running, but the new Dokploy doesn't know
  them. All volumes of your apps are kept.

### `up` flags

| Flag | Meaning |
|---|---|
| `--dokploy-port <n>` | Host port for Dokploy (default 3000, or the port of an existing install). On Linux it also moves an existing install, and opens a port that was closed. On Windows and macOS, run `down` first |
| `--dashboard-port <n>` | Host port for the dashboard (default 3001) |
| `--host-ip <IPv4>` | Pin the host address used for automatic URLs; persisted as an explicit override |
| `--expose` | Publish the dashboard on all interfaces — a Dokploy login is required but there's **no TLS**; requires confirmation (`--yes` in scripts) |
| `--skip-traefik` | Don't run the Traefik proxy (domains won't route); default on Docker Desktop. On Linux, this removes Dokploy's Traefik. To get it back, run `switchyard config set skipTraefik false`, then `switchyard up`. A new install still needs ports 80 and 443 free until it's done |
| `--no-http-logs` | Stop recording visits to your sites, and turn off the dashboard's HTTP Logs view. Stays off in later runs until you use `--http-logs` |
| `--tag <tag>` | Dashboard image tag (default: the CLI's own version; `latest` works too). It's stored as `imageTag` |
| `--email` / `--password` / `--admin-name` | Dokploy admin identity (otherwise prompted or generated) |
| `--headless` | Never prompt; generate missing credentials; implies `--no-claude` |
| `--no-claude` | Skip the Claude Code step |
| `--force` | Install over leftover Dokploy data volumes (the scripts' `FORCE=1`) |
| `--yes` | Assume yes on confirmations |

New installs use `dokploy/dokploy:v0.32.0` by default. Set `DOKPLOY_VERSION`
to override the tag. Re-running `up` keeps the existing Dokploy service's image.
On Linux, `ADVERTISE_ADDR` overrides the Swarm advertise IP.

If you closed Dokploy's port on Linux, for example because Dokploy has its own
domain, `up` stops and says so. `switchyard up --dokploy-port 3000` opens it and
goes on. Afterwards you can close it again:

```bash
docker service update --publish-rm mode=host,target=3000 dokploy
```

The dashboard works without this port. `switchyard deploy` and other commands on
the server need it.

### Deploy a directory

`switchyard deploy` is the Railway `up` equivalent: it deploys the current
directory. `switchyard up` continues to install and start the platform.

```bash
switchyard deploy
switchyard deploy ./my-app --service web --project demos
switchyard deploy . --service web --project demos --detach
```

| Argument / flag | Meaning |
|---|---|
| `[path]` | Directory to upload (default: the current directory) |
| `--service <name>` | Reuse or create an application with this exact name in the linked or selected environment (default: linked service or directory name) |
| `--project <name>` | Reuse or create a project with this exact name |
| `--detach` | Return once the deployment is queued, without waiting for the result |
| `--domain` | Request a local HTTP route on desktop or a public domain on a server, including for an existing private application |
| `--no-domain` | Skip route creation and keep any existing domains |
| `--include-env` | Allow `.env` and `.env.*` files through the env-file guard; ignore rules still apply |
| `--builder <builder>` | Build with `nixpacks`, `dockerfile`, `railpack`, `static`, `heroku_buildpacks`, or `paketo_buildpacks` (default: an existing application keeps its builder; a new one uses the root `Dockerfile` if there is one, otherwise Nixpacks) |

With no target flags, deploy uses `.switchyard/link.json` in the current
directory, even when uploading a different `[path]`. `--service` overrides
the linked application within its environment. `--project` selects a project
by name and ignores the link; without `--service`, the application name then
defaults to the upload directory name. A stale link fails with guidance to
run `switchyard link` again.

Without a link or `--project`, the CLI uses the only existing project, or creates
`Default` if there are none. If several projects exist, choose one with
`--project`. Within that project it uses the `production` environment, or
the only environment if there is no `production`; ambiguous selections fail
with guidance instead of choosing a target silently. The application name
defaults to the upload directory name when no link or `--service` is supplied.

Use `switchyard deploy ./my-app --check` to pack and check a directory locally
without signing in, uploading it or changing a service. It reports the predicted
builder and HTTP port for a new app. An existing app keeps its configured builder.

The CLI recognizes a root `Dockerfile`, Node (`package.json`), Python
(`requirements.txt`, `pyproject.toml` or `Pipfile`) and Go (`go.mod`).
A root `index.html` with only public web assets can use static hosting on
port 80 automatically. Mixed folders, dotfiles and configuration files
prevent automatic static detection. Review every packed file before using
`--builder static`, since all included files can become publicly readable.
Other projects can supply a Dockerfile or an explicit builder.

The CLI uploads a ZIP using Dokploy's drop deployment source. Reusing an
application replaces its source; its builder, variables, and domains remain
configured. Use `--builder` to build it another way. Packing honors
`.gitignore` files, including nested ones, and the root `.dockerignore`
(or `Dockerfile.dockerignore`, which takes precedence when present).
Negation (`!`) rules apply within each ignore system; Docker rules never
override Git exclusions. The `Dockerfile` and Docker ignore files are
retained despite Docker exclusions so builds can use them. `.git`,
`.switchyard`, and `node_modules` are always excluded. Files named `.env` or
`.env.*` at any depth are excluded by default, except `.env.example`; the CLI
prints the excluded paths. Use `--include-env` to opt in to uploading these
files (it does not override Git or Docker ignore rules). Symlinks are skipped
with a notice. The active CLI config and session cache (including temporary
write files) are always excluded, even if `SWITCHYARD_CONFIG` places them
inside the source directory.
Both the total included file size and the ZIP are
limited to 100 MiB; use ignore rules to remove build output or other large
files if the upload is too large. Dokploy's ZIP extraction does not preserve
executable bits; if the build runs uploaded scripts, make them executable
in the Dockerfile (for example, `RUN chmod +x ./start.sh`).

Deploy uses the configured Dokploy URL (or the local Dokploy port) and the
current user's credentials/session. By default it streams the new deployment's
build log while polling for up to 15 minutes. Failure or timeout exits with
an error. `--detach` returns after queueing the upload.
The CLI masks recognizable credentials and configured secret values in build
output and omits individual lines longer than 16,384 characters. Build scripts
should keep sensitive data out of their logs.
Existing domains are preserved. For a local desktop install, follow
[Local ingress](#local-ingress-demo-domain-routing) below.
For a newly created application on a remote endpoint or a Linux installation
with managed Traefik enabled, deploy requests a public
URL before the upload, so the application keeps it if its first deployment
fails. The run that creates the URL shows it right away and says that it's
public. The URL and the injected `PORT` use your own `PORT` variable if you set
one, then the first port the root `Dockerfile` exposes (80, 443 or from 1024
up, if it has one) or port 80 for the `static` builder, then 3000.
An application that has already been deployed without a public URL keeps
its variables, because other applications may reach it on its current port.
An existing private application requires `--domain` to opt in, and gets its URL
after success (after upload acceptance with `--detach`). A configured
`hostIp` is used in the generated address, as in dashboard quick deploy, unless
it's private and Dokploy knows a public one. If automatic domain creation is
unavailable, deployment continues with guidance to attach a domain in the
dashboard. Use `--no-domain` to skip creation.

### Link a directory

```bash
switchyard link --project demos --service web
switchyard deploy
```

`link` selects existing resources only. `--project` and `--service` accept
an exact name or ID. Without `--project`, there must be only one project.
The environment is `production`, or the only environment if there is no
`production`. Without `--service`, it selects the application matching the
current directory name, or the only application. Ambiguous selections fail
with guidance.

The command writes project, environment, and application IDs to
`.switchyard/link.json` in the current directory and prints a reminder to
add `.switchyard/` to your `.gitignore`. It does not edit `.gitignore` for
you. Re-run `link` to change the target or replace a stale link.

### Manage application variables

```bash
switchyard variables                         # same as variables list
switchyard variables list --reveal
switchyard variables set NODE_ENV=production 'GREETING=hello world'
switchyard variables unset GREETING
switchyard variables set NODE_ENV=production --deploy
switchyard variables list --service web
```

Variables use the linked application. `--service <name-or-id>` selects a
different application in the linked environment; without a link, it must
uniquely identify an existing application across projects and environments.
These commands use the local Dokploy configured by `switchyard up`.

`list` masks values unless `--reveal` is given. `set KEY=VALUE...` and
`unset KEY...` preserve other variables, comments, and lines in the app's env
configuration. Changes print `redeploy to apply`; add `--deploy` to queue a
deployment of the application's configured source immediately instead.
New keys must use letters, digits, and underscores, without a leading digit.
Values that cannot be represented safely in dotenv are rejected before saving.
So are links to another service, such as `${{Postgres.DATABASE_URL}}`: only the
dashboard can fill them in, so set them in the app's Variables tab. Write a link
to one of the app's own variables exactly like its name, without spaces:
`${{MODE}}`.

## Configuration

Setup never requires editing a file; everything `up` decides is persisted so
you can change it **afterwards**:

| OS | Config file |
|---|---|
| Linux host installation (root) | `/etc/switchyard/config.json` |
| Linux client commands (non-root) | `$XDG_CONFIG_HOME/switchyard/config.json`, or `~/.config/switchyard/config.json` |
| Windows | `%APPDATA%\switchyard\config.json` |
| macOS | `~/Library/Application Support/switchyard/config.json` |

Override the location with the `SWITCHYARD_CONFIG` environment variable. The
config stores the Dokploy admin password. On POSIX, the CLI writes the config
and session cache with mode 0600. On Windows, keep them in a directory whose
ACL restricts access to your account.

Linux `up` still manages the host installation and reports
`Run with sudo: needs to write /etc/switchyard` when root is required.
Client commands (`deploy`, `link`, `variables`, `mcp serve`, and API status) can use a
separate per-user config without reading or copying root's secrets:

```bash
switchyard config set dokployUrl http://localhost:3000
switchyard config set adminEmail you@example.invalid
switchyard config set adminPassword
switchyard status
```

These settings save to the user's mode-0600 config and do not recreate the
host's dashboard. Use your own Dokploy credentials; no root credentials are
copied automatically. Omit the password argument to enter it at a masked prompt,
or pipe the value from a secret manager. For a remote host, set its HTTPS
Dokploy URL. Keep each endpoint or account in a separate `SWITCHYARD_CONFIG`
outside your deployment directories.
With `dokployUrl` set, status uses the authenticated Dokploy API without
requiring Docker. Local status uses the Docker CLI with your existing group
permissions. Docker group membership grants root-equivalent access to the host.
Users who only need the Dokploy API can use the client config above.

Client sessions are cached beside their config with an expiry. Client commands
reuse the session. An API 401 renews it once.
Changing credentials or endpoints with `config set` clears the cached session.
`switchyard up` verifies the password it gives the dashboard and caches the
resulting session for subsequent commands.
A rejected sign-in (401/403), an unavailable server, and sign-in rate limiting
produce distinct errors. Dokploy allows three sign-ins in ten seconds, for
everybody together. The CLI waits that out and tries once more.

| Key | Default | Meaning |
|---|---|---|
| `dokployPort` | `3000` | Host port Dokploy publishes (adopted from existing installs). To move an existing Dokploy, run `up` with `--dokploy-port <n>`. On Windows and macOS, run `down` after `config set`, then `up` |
| `dokployUrl` | `""` | Client API URL. Empty uses `http://localhost:<dokployPort>`. Remote endpoints require HTTPS. Loopback also accepts HTTP. |
| `dashboardPort` | `3001` | Host port the dashboard publishes |
| `expose` | `false` | `false` = bind 127.0.0.1 |
| `assumeHttps` | `false` | Force Secure session cookies for TLS proxies that omit `X-Forwarded-Proto: https`. Adds `SWITCHYARD_ASSUME_HTTPS=1` only when enabled; plain HTTP sign-in will stop working |
| `skipTraefik` | `false` on Linux, `true` on Docker Desktop | Skip the reverse proxy |
| `httpLogs` | `true` | Record visits to your sites, for the dashboard's HTTP Logs view. After `config set httpLogs false`, run `switchyard up` to stop the recording |
| `localIngress` | `false` | Opt-in demo Traefik (see [Local ingress](#local-ingress-demo-domain-routing)); `up` re-converges it when set |
| `localIngressHttpPort` | `8080` | Host HTTP port for the demo proxy |
| `localIngressHttpsPort` | `8443` | Host HTTPS port for the demo proxy |
| `adminName` / `adminEmail` / `adminPassword` | — | The Dokploy admin the dashboard signs in with |
| `sessionSecret` | `""` (generated at install) | CSPRNG secret that signs the dashboard's session cookie |
| `image` | `ghcr.io/sbdeals/switchyard` | Dashboard image repo |
| `imageTag` | `""` (= CLI version) | Keep the dashboard on this image tag. `latest` is only downloaded again when another setting changes |
| `dokployUrlInContainer` | `http://dokploy:3000` | How the container reaches Dokploy (service DNS) |
| `hostIp` | `""` (auto-detected on Linux) | Host IPv4 handed to the dashboard as `SWITCHYARD_HOST_IP`. `config set hostIp <ip>` pins it; setting it to `""` resumes automatic detection on the next Linux `up`. Unset on Docker Desktop / dev |
| `hostIpSource` | `auto` | `auto` refreshes the address each Linux `up`, but keeps a public one when only a private one is found; `explicit` preserves a pinned `hostIp` |
| `store` | `true` | Provision the `switchyard-metrics` Postgres so dashboard metrics persist; `false` turns the store off |
| `storePassword` | `""` (generated once) | CSPRNG password for the `switchyard-metrics` Postgres |

Change a setting and apply it in one step — `set` recreates the container
when the value affects it. On Linux, use `sudo switchyard config ...` to
change the host installation's settings; commands without sudo edit only
your client config:

```bash
switchyard config set dashboardPort 3101
switchyard config set adminPassword                  # after changing it in Dokploy
switchyard config set imageTag ""                    # the dashboard has the CLI's version again
```

Editing the JSON by hand is fine too — run `switchyard up` afterwards to
converge (it recreates the container only when the rendered spec's hash
changed). `switchyard config list` and `set` confirmations redact
`adminPassword`, `sessionSecret`, and `storePassword` unless you pass
`--show-secrets`. `switchyard config get <key>` always returns the raw value,
including secrets, without requiring `--show-secrets`.

Older configs did not distinguish detected addresses from manual overrides.
An address with no `hostIpSource` is treated as automatic on upgrade so old
cached IPs can recover: another public address that `up` finds replaces it, and
`up` says so. Re-pin an intentional old override once with
`switchyard config set hostIp <IPv4>`. When editing JSON directly, set
`hostIpSource` to `explicit` alongside a pinned `hostIp`. To resume detection
while retaining the last known address until detection succeeds, use
`switchyard config set hostIpSource auto`.

Up to 0.2.0, `hostIp` could also be a host name or an IPv6 address. Such a value
is ignored now. Commands say so until `up` finds the address or you set one.

If service DNS doesn't work in your setup, point the container at the host
instead:

```bash
switchyard config set dokployUrlInContainer http://host.docker.internal:3000
```

### Ephemeral-IP hosts

Reserve a static public IP to keep generated URLs stable. If the host uses
an ephemeral address, run `switchyard up --headless --no-claude` after each
boot, using the same config as the original install. Then open an application's
**Overview** or **Networking** tab and click **Update N auto URLs** to repair
stale generated hosts and Dokploy's saved server IP. The dashboard shows the
current detected address and addresses embedded in existing auto domains.
Application routing updates immediately; affected Compose stacks need a
redeploy to apply their new routing labels.

For an already configured Linux host, a systemd unit can refresh the
dashboard environment at boot:

```ini
# /etc/systemd/system/switchyard-up.service
[Unit]
Description=Refresh Switchyard after boot
Wants=network-online.target
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=oneshot
Environment=SWITCHYARD_CONFIG=/etc/switchyard/config.json
ExecStart=/usr/local/bin/switchyard up --headless --no-claude
TimeoutStartSec=10min
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
```

This needs `sudo npm install -g switchyard-cli`. Replace the executable path with
`command -v switchyard` and ensure Node is
on the service's `PATH`. If this install already uses `expose=true`, append
`--yes` to acknowledge that existing exposure setting. Enable the unit with
`sudo systemctl enable switchyard-up.service`; inspect a boot run with
`journalctl -u switchyard-up.service -b`. Boot refresh detects the IP and
converges the dashboard; repairing saved app URLs remains an explicit click.

## Local ingress (demo domain routing)

Windows and macOS installations use an optional local Traefik proxy.
On a fresh install, deploy once to let Dokploy write its routing config.
Run all three commands from the same app directory with the same project
and service selection.

```bash
switchyard deploy --no-domain
switchyard local-ingress up
switchyard deploy --domain
```

Open the printed link on the **computer running Switchyard**, for example
`http://web-ab12cd.localhost:8080`. The domain stored in Dokploy is just
`web-ab12cd.localhost`. Its target port is the app's internal port. The
browser uses the proxy's host HTTP port, set by `localIngressHttpPort`.
The proxy reserves ports 8080, 8443 and 8081 by default. If llama.cpp
already uses 8080, run `switchyard config set localIngressHttpPort 9090`
before starting the proxy.

On desktop, `--domain` checks the local proxy before uploading. It reuses
an enabled HTTP root route under `.localhost` or adds one for a confirmed
local app. Before printing a ready link, the CLI checks that an unknown
host gets a 404 and the app's `/` returns a 2xx response. Both checks go
to loopback without credentials or redirects. With `--detach` the CLI
reports a queued route and skips the app check. Other configured addresses
remain unverified.

To use a custom name, point it at `127.0.0.1`, choose **None** for the
certificate in Networking and leave **HTTPS** off. Open it with the same
HTTP port. Remote dashboard viewers see public HTTPS links first, then
public HTTP links, then loopback links. On a loopback dashboard with a
configured desktop route, custom HTTPS and HTTP domains come first,
followed by the desktop route and then automatic domains. Disabled routes
remain editable without links. Use a public HTTPS proxy or managed Traefik
on Linux for public sites.

`local-ingress` requires a local Docker engine. It keeps the selected
endpoint through the operation and verifies the engine again in the Linux
script. The proxy binds to loopback unless the stack is exposed. With
`--expose`, anyone who reaches the proxy can request the app.
`switchyard up` restores the proxy when enabled. Run
`switchyard local-ingress down` to disable it. Proxy changes refresh a
running managed dashboard and leave stopped or separately managed ones alone.

## Security: login required, but no TLS

The dashboard requires signing in with a **Dokploy account** at `/login` (the
first admin the CLI registers works). What a login can do depends on the role
that person has in Dokploy. The first account can do everything, including
reading database passwords and container logs, and the dashboard itself speaks
plain HTTP. Because of that:

- The container binds **127.0.0.1** by default. On a server, reach it with an
  SSH tunnel:

  ```bash
  ssh -L 3001:127.0.0.1:3001 you@your-server
  # then open http://localhost:3001 locally
  ```

- `--expose` (or `config set expose true`) binds 0.0.0.0 and makes the CLI
  shout at you first. On an internet-reachable machine, put an HTTPS reverse
  proxy in front — credentials and session cookies should not cross networks
  in the clear.
- Session cookies are `Secure` when the first `X-Forwarded-Proto` value is
  `https` (case-insensitive). If your TLS proxy omits it, use
  `switchyard config set assumeHttps true`. Keep this off for plain HTTP,
  including the default localhost and desktop install.
- Logout asks Dokploy to revoke the user's session with a three-second deadline,
  then clears the browser cookie. Successful revocation also rejects copied
  cookies; if Dokploy is unavailable, only local sign-out is guaranteed.

## Migrating an existing install

**A server already running Dokploy (e.g. installed by `make up` or dokploy.com's
installer):** just run `up`. It detects the `dokploy` service, adopts its
published port, asks for the existing admin credentials (terminal prompt),
and adds the managed dashboard container. If you previously ran the dashboard
with `npm run dev`/`npm run start`/systemd, stop that process first or pass
`--dashboard-port` — the default 3001 will conflict.

**A Windows machine with the Path B stack (Dokploy on :3300):** run
`npx switchyard-cli up`. The :3300 publish is adopted automatically; enter
your existing admin email/password when prompted. A host-side dev dashboard
on :3101 can be retired afterwards, or kept — give the container a different
port with `--dashboard-port` if you want both.

**Fresh slate:** `switchyard down --purge` then `switchyard up`.

## Developing the dashboard (dev mode)

Contributors keep the classic loop — the CLI doesn't change it:

```bash
cd dashboard
cp .env.example .env.local   # DOKPLOY_URL / DOKPLOY_EMAIL / DOKPLOY_PASSWORD
npm install
npm run dev                  # http://localhost:3001
```

The development server also accepts `127.0.0.1` and `[::1]` for Next.js
assets. Use a free port if the managed dashboard is already running.

Dev mode and the managed container read the same four env vars; the container
just gets them injected by the CLI instead of from `.env.local`. Building the
production image locally:

```bash
docker build -t ghcr.io/sbdeals/switchyard:dev dashboard/
switchyard config set imageTag dev
```

## Relationship to `make up`

The Makefile targets are unchanged and remain the contributor-facing path on
Linux; on Linux the CLI literally runs the same `scripts/*.sh` (they ship
inside the npm package). `switchyard up` adds what the scripts don't do:
admin registration, the managed dashboard container, config persistence, and
Windows/macOS support.


## Computers, models and teammates

See [Devices and AI](devices.md) for pairing, scope, failover and revocation.
The [CLI examples](../cli/README.md#connect-a-computer) cover `join`, `devices`,
`ai` and `team`. For scoped agent access, see the
[MCP dashboard tools](../mcp/README.md#dashboard-jobs-and-ai).
