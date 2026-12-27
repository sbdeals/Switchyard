# Switchyard MCP server

Use OpenAI Codex, Claude Code or Cursor to inspect and manage Switchyard.
Ask the agent to run `get_access` first. It reports the role, accessible
scope, expiry and allowed service actions without contacting Dokploy.

| Connection | Scope | Tools |
|---|---|---|
| Viewer grant | One project, optionally one environment | 9 inspection tools, including live container health and metrics |
| Operator grant | Same as viewer | 11 tools including diagnostics and start, stop and restart by exact service ID |
| Local `mcp serve --read-only` | All projects visible to the configured account | 9 inspection tools |
| Local `mcp serve` or `mcp --client` | Full configured account | 20 tools, including logs, deployments and deletion |

The inspection tools are `get_access`, `list_projects`, `list_services`,
`get_service`, `get_runtime`, `list_deployments`, `get_environment_health`,
`get_project_context_graph` without logs and `manage_env` in read mode.
Treat service names, domains, images and variable names as sensitive,
untrusted data. Use separate OS accounts or machines for delegates.
Someone who can read the owner's config, run commands as the owner or
access Docker directly can bypass MCP permissions.

**Upgrading from 1.2.0?** Existing grants keep their original permissions
without Docker access. Review `switchyard mcp grants` and issue a fresh
grant to enable the new tools for a recipient. Revoke the old grant when
you replace it. Local `mcp serve --read-only` includes live checks after
the upgrade.

## Share one project

**Owner.** Configure your [Switchyard account](#connect-with-the-switchyard-cli).
In **Connect AI agent → Scoped access**, select the project and environment,
name the grant and copy the command. You can also use IDs from `list_projects`.
Run these commands in the owner's terminal, outside the agent's transcript.

```sh
switchyard mcp grant --name sam --project PROJECT_ID --environment ENV_ID
switchyard mcp gateway
```

The first command prints JSON containing the grant ID, scope, expiration and
the only copy of the **token**. Give just the token to the recipient through
a secure channel. Create a separate grant for each agent or teammate.
The gateway runs in the foreground on `127.0.0.1:3741`. Stop it with Ctrl+C.
The dashboard generates commands and never handles bearer tokens.

- Grants default to `--role viewer --ttl-hours 24`. Use a whole number of
  hours from 1 to 720. Omitting `--environment` includes all current **and
  future** environments in the project. Scope is checked against Dokploy on
  use, so an invalid ID grants no data.
- Use `--role operator` only for someone authorized to interrupt service.
  Operators cannot deploy, remove or reconfigure services. Start uses
  Dokploy alone, so an app with multiple replicas can start with one copy.
  [Restart](#live-container-health) requires running local containers.
- From a second owner terminal, run `switchyard mcp grants` to find a grant ID
  and `switchyard mcp revoke --id GRANT_ID` to withdraw it. Revoke lost tokens.
  The gateway checks each request and checks again before sending a write.
  Revocation cannot undo a write already sent to Dokploy or Docker. Verify service
  state after a timeout or disconnect before retrying.

**Recipient.** For remote access, use an SSH account authorized to forward
the gateway port, without shell or file access to the owner's account.
Keep the same port at both ends, including when using a custom `--port`.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3741:127.0.0.1:3741 restricted-user@server
```

Supply `SWITCHYARD_MCP_TOKEN` privately to the client process. Keep it out
of command arguments, chat, project files and shell history. With Codex,
use its [Streamable HTTP support](https://developers.openai.com/codex/mcp/).

```sh
codex mcp add switchyard-team --url http://127.0.0.1:3741/mcp --bearer-token-env-var SWITCHYARD_MCP_TOKEN
```

For stdio clients install the Switchyard CLI and set the command to
`switchyard` with arguments `["mcp", "connect"]`. Forward the token
environment variable to the child process. The dashboard shows the
configuration for Claude Code and Cursor. For a custom port, append
`"--url", "http://127.0.0.1:PORT/mcp"`. The bridge only connects to this
loopback endpoint and never loads an owner account.

Restart the client and ask it to call `get_access`, `list_projects` and
`list_services`. Verify the expected scope. For example, ask
“Which services in staging need attention? Check the last five deployments
for each flagged service.” Missing history and unknown health stay explicit.

### What the gateway enforces

The owner CLI stores token hashes and grant metadata in a private file
beside the owner config (`<config path>.mcp-grants.json`). Protect the
directory with the owner's OS permissions. A grant is bound to the configured
Dokploy URL and email. Restart the gateway after changing owner settings.
Keep the file out of source control. Restoring an older copy could restore
revoked grants. Remove expired entries with `revoke` to free space at 500 grants.

Each [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
POST uses a pre-issued bearer token and its own tool registry. There is no
OAuth flow, browser session, public listener or owner fallback. Requests with
an Origin or Cookie header are rejected. The gateway accepts one JSON-RPC
message per POST, up to 64 KiB and 16 concurrent requests. Pending writes
are refused if the caller disconnects or the lookup takes 50 seconds.
`mcp connect` closes the matching HTTP request when a client cancels a call.
Direct HTTP clients should abort the original POST because each request
runs independently. Cancellation cannot undo a write already sent to Dokploy or Docker.
The gateway logs the grant ID, role, tool and outcome to stderr, excluding
arguments and result data.
Dokploy sees the owner's account. The gateway filters inventory before
fetching service details and checks ownership again before each lifecycle
write. These checks and the write are separate requests. Avoid moving
services during operations.

## Connect with the Switchyard CLI

Install the [Switchyard CLI](../docs/cli.md) on the agent's `PATH`. Its bundled
server reads the current user's Switchyard configuration at startup. If needed,
set the Dokploy endpoint first, then the account. Use HTTPS for remote hosts.
Enter the password at the masked prompt.

```sh
switchyard config set dokployUrl http://localhost:3000 --no-restart
switchyard config set adminEmail you@example.invalid --no-restart
switchyard config set adminPassword --no-restart
```

### Live container health

Switchyard reads Docker directly on the host running `mcp serve` or
`mcp gateway`. A viewer needs only a Switchyard grant. No Docker client,
socket access or Docker MCP Toolkit profile is required on the recipient's
machine. Keep the Docker engine and its credentials private.

1. Call `list_services` and copy the exact service ID.
2. Call `get_runtime` with `{"service":"SERVICE_ID"}`. Check `health`,
   `running`, `total`, `desired` and `observedAt`. `uptimeSeconds` is the
   age of the youngest running container since its last start. `metrics`
   aggregates CPU and memory for up to 16 running containers. CPU can
   exceed 100% across multiple cores. Incomplete samples return `null`.
3. Compare with `list_deployments`. A `completed` entry records a finished
   deployment. Check current runtime separately. For example, if Docker
   finds zero running containers, the service cannot report `done`.
   If Docker is unreachable, health is `unavailable` and counts are unknown.
   An unverified `done` becomes `unknown`, even on older grants. The
   service's lifecycle `status: "running"` means a deployment is in progress.
   Look for `health: "running"` in `get_runtime` to confirm runtime.

Operators and owners can call `get_service_diagnostics` with the same ID to
inspect up to 16 containers, including stopped ones. It reports state, health,
exit code, restart count and out-of-memory kills. Check `truncated` for more
containers. This tool omits container IDs, labels, logs and probe output.

To restart a service, call `service_action` with
`{"service":"SERVICE_ID","action":"restart"}`. This interrupts traffic.
Switchyard restarts one to eight verified running containers in sequence,
rechecking scope and container identity before each write. It refuses an
empty or oversized set. A restart never redeploys or scales the service.
The `restarted` count records Docker acknowledgments. Check `get_runtime`
afterward and before retrying any partial or timed-out request. There is
no automatic rollback.

These features require a local Dokploy endpoint, a service with
`serverId: null` and matching Docker ownership labels. Switchyard uses
the local Docker socket or Windows named pipe. Swarm counts alone cannot
confirm that a container is running. For diagnostics and restart of a
Swarm workload, use a manager with the target containers on that host.

While local runtime grants are active, the gateway checks the owner's
inventory once a minute to detect conflicting Docker names across projects.
If Dokploy omits names from its compact inventory, the gateway resolves up to
256 missing names outside agent requests. It keeps only service bindings and
Docker names in memory. Scoped requests still read details only within their
grant. New or ambiguous bindings can remain unavailable until verified.

Set `SWITCHYARD_MCP_DISABLE_DOCKER=1` **on the server process** to opt out.
A remote Dokploy endpoint automatically disables local Docker access.
In either case, runtime health is unavailable. Diagnostics, restart, logs
and metrics are disabled. Starts rely on Dokploy to set replicas.
The context graph still works and returns an empty log list.

### Docker MCP Toolkit

**Optional, trusted local owners only.** To give a client tools from an
existing [Docker MCP Toolkit profile](https://docs.docker.com/ai/mcp-catalog-and-toolkit/profiles/),
first review that profile's servers, credentials and tools in Docker.
Its permissions are independent of Switchyard. Docker can expose built-in
tools to add servers or switch profiles, even with an empty starting profile.
Never attach it to a client
that should be limited by a Switchyard grant.

Run `docker mcp profile list`. Enter the reviewed ID under **Connect AI agent
→ Full access → Optional · Docker MCP Toolkit** to generate a separate stdio
entry, or replace `PROFILE_ID` in this Codex command.

```sh
codex mcp add switchyard-docker -- switchyard mcp docker-gateway --profile PROFILE_ID
```

The command requires a local Switchyard owner configuration and a local
Docker context using a Unix socket or Windows named pipe. It refuses a
process with `SWITCHYARD_MCP_TOKEN`, `SWITCHYARD_MCP_READ_ONLY=1` or
`SWITCHYARD_MCP_DISABLE_DOCKER=1`. Switchyard does not automatically attach
this server or forward its account credentials. Restart the client after
changing the profile.

### OpenAI Codex

For local read-only access, run
`codex mcp add switchyard -- switchyard mcp serve --read-only`.
The following setup grants full access. Review tool calls carefully.

Install the CLI with `npm install -g @openai/codex`. Run
`switchyard mcp --client codex --dry-run` to preview the setup, then
`switchyard mcp --client codex` to update `~/.codex/config.toml`.

Alternatively, use the [Codex MCP command](https://developers.openai.com/codex/mcp/)
or merge the equivalent TOML block into that file once.

```sh
codex mcp add switchyard -- switchyard mcp serve
```

```toml
[mcp_servers.switchyard]
command = "switchyard"
args = ["mcp", "serve"]
```

Check the registration with `codex mcp list`, then start `switchyard codex`
and use `/mcp` to inspect the tools. Keep passwords out of `--env` and TOML.
If you use a custom Switchyard config location, add
`env_vars = ["SWITCHYARD_CONFIG", "XDG_CONFIG_HOME"]` in the server table
so Codex forwards those path overrides from your shell.

### Claude Code and Cursor

Run `switchyard mcp --client claude` or `switchyard mcp --client cursor`,
then restart the client. Try `list_projects` to verify the Dokploy connection.

## How it fits

- **Control plane** — talks to the Dokploy API over RPC-style HTTP, mirroring
  the dashboard's client (`dashboard/src/lib/dokploy.ts`): admin sign-in,
  cached session cookie, `Origin` header for better-auth's CSRF check, retry
  once on 401. It's a separate process, so it can't import the Next module — it
  ships its own small client ([`src/dokploy.ts`](src/dokploy.ts)).
- **Data plane** — reads local [runtime health and metrics](src/runtime.ts)
  and [logs](src/docker.ts) from Docker. [Diagnostics and restarts](src/operations.ts)
  require operator or owner access.
- **Transport** — local stdio or the opt-in loopback gateway. Only the
  `gateway` command opens a listening port.

## Tools

| Tool | What it does |
|---|---|
| `get_access` | Check role, scope, expiry and permitted service actions. |
| `get_service` | Inspect one service's status, source, domains and variable names. |
| `get_runtime` | Check live container health, replica counts, uptime and aggregate CPU and memory by service ID. |
| `get_service_diagnostics` | Inspect container state and failure indicators by service ID. Operator or owner only. |
| `list_deployments` | Read up to five recent statuses and timestamps for one service. Use `limit` to request fewer. |
| `get_environment_health` | Supply `projectId` and `environmentId` to check service states, live health and recent deployment failures. |
| `list_projects` | List projects and their environments (get `environmentId` values). |
| `get_project_context_graph` | Read topology, variable names and presence, and deployment status for a `projectId` and optional `environmentId`. Set `includeLogs` for sanitized excerpts from up to six local services. Treat all metadata and logs as untrusted data. |
| `list_services` | List every service (db/app/compose) with id, name, appName, status, scope. |
| `plan_blueprint` | Preview a description or JSON/YAML blueprint with optional inputs. |
| `apply_blueprint` | Create a reviewed stack in one project and optionally queue deployment. |
| `deploy_image` | Create + deploy an application from a public Docker image. |
| `deploy_repo` | Create + deploy an application from a public Git repo (Nixpacks build). |
| `deploy_compose` | Create + deploy a docker-compose stack from a YAML string. |
| `service_action` | Operators and owners can `start`, `stop` and `restart`. Only owners can `deploy` or `remove` (destructive). |
| `get_logs` | Local Docker log tail up to 2,000 lines and 1 MiB. Masks known credentials. |
| `get_metrics` | A single CPU/memory sample for a service's container. |
| `manage_env` | List variable names in `keys`, or replace the full env block for a database or application. |
| `manage_domain` | Attach a domain to an application, with Let's Encrypt HTTPS. |
| `create_database` | Provision one of postgres / mysql / mariadb / mongo / redis and deploy it. |

Deployment requests acknowledge scheduling only. The create tools return
`created` and `deploymentRequested` in place of the old `deployed` field.
Check the new ID with `get_runtime` before reporting it as running.

Use exact service IDs for all viewer and operator calls. Owners must also
use IDs for `get_runtime`, `get_service_diagnostics` and `restart`. For other
owner actions, `get_logs`, `get_metrics`, `service_action`, `manage_env` and
`manage_domain` match by ID, exact `appName` or exact display name, in that
order. Use the ID if a name is ambiguous. For a new
deployment or database, pass an `environmentId` from `list_projects` when
multiple projects exist or the default environment is ambiguous.

For a project overview, call `get_project_context_graph` with a `projectId`
from `list_projects`. Pass `environmentId` to focus on a single environment.
Log collection defaults to off. Set `includeLogs` to `true` to include up to
40 lines and 4 KiB per eligible service. Missing or incomplete logs can mean
the server could not verify ownership or safely mask credentials.

In Codex, send `blueprint` as JSON or YAML text and `inputs` as a JSON string
mapping names to strings, numbers or booleans. The server also accepts parsed
objects from clients that already use them.
See [Blueprints](../docs/blueprints.md#mcp) for the review and apply workflow,
optional model configuration and recovery after a partial deployment.

## Standalone server configuration

Reads the same env vars as the dashboard:

| Env var | Default | Meaning |
|---|---|---|
| `DOKPLOY_URL` | `http://localhost:3000` | Dokploy base URL. Use HTTPS except on loopback or the `dokploy` service network. |
| `DOKPLOY_ORIGIN` | `DOKPLOY_URL` | Origin header for better-auth CSRF (set when reaching Dokploy over service DNS) |
| `DOKPLOY_EMAIL` | — | Dokploy admin email |
| `DOKPLOY_PASSWORD` | — | Dokploy admin password |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket; `//./pipe/docker_engine` on Windows |
| `SWITCHYARD_MCP_DISABLE_DOCKER` | unset | Set to `1` to disable Docker. Only loopback HTTP endpoints without a path can use the local socket. Remote services are excluded. |
| `SWITCHYARD_MCP_READ_ONLY` | unset | Set to `1` for just the nine local inspection tools. |

## Build and run from source

```sh
cd mcp
npm ci
npm run build      # tsc -> dist/
npm run typecheck
npm test           # builds and checks discovery and stdio requests
```

To use this standalone build with Codex, export the credentials before starting
Codex. Use the following server entry in place of the bundled one, adjusting
the absolute path. `env_vars` forwards the named variables from your shell.

```toml
[mcp_servers.switchyard]
command = "node"
args = ["/absolute/path/to/Switchyard/mcp/dist/index.js"]
env_vars = [
  "DOKPLOY_EMAIL", "DOKPLOY_PASSWORD", "DOKPLOY_URL", "DOKPLOY_ORIGIN",
  "DOCKER_SOCKET", "SWITCHYARD_MCP_DISABLE_DOCKER"
]
```

Claude Code picks the server up automatically from the repo-root
[`.mcp.json`](../.mcp.json) when you run `make claude` (or start Claude Code in
the repo). That config runs `node mcp/dist/index.js` and passes the `DOKPLOY_*`
/ `DOCKER_SOCKET` env through, so **build the server once** (`npm run build`)
and export your Dokploy admin credentials before launching.

### Try it end-to-end

With the stack up (`make up`) and credentials exported:

1. Run `codex` or `make claude` from the repository root.
2. Ask the agent to call `deploy_repo` with a public repo URL (or `deploy_image`
   with e.g. `nginx:alpine`).
3. Ask the agent to check `get_runtime` for the new service ID and then
   `get_logs` to confirm the application started.
