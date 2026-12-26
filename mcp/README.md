# Switchyard MCP server

The Switchyard [Model Context Protocol](https://modelcontextprotocol.io) server
lets OpenAI Codex, Claude Code and Cursor manage Dokploy over stdio. Agents can
deploy an app, add a domain and read container logs.

Only connect trusted clients. Tools can change or remove services across
projects. Treat service logs and tool arguments as sensitive. Review tool
calls before approving them. The server lists environment keys only and
keeps newly generated database passwords in Dokploy.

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

When the configured endpoint differs from the local Dokploy installation,
`switchyard mcp serve` disables access to the local Docker socket. In that case,
`get_logs` and `get_metrics` are unavailable and starting an app relies on
Dokploy alone to set the number of replicas. The context graph still works
without Docker and returns an empty log list. Local Docker reads and replica
updates require Dokploy to confirm a local service with `serverId: null`. The
graph also checks ownership labels before reading a container's logs.

### OpenAI Codex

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
- **Data plane** — reads container logs and a metrics sample straight from the
  Docker engine via `dockerode` ([`src/docker.ts`](src/docker.ts)), the same
  approach as `dashboard/src/lib/docker.ts`. Logs/metrics come from Docker, not
  Dokploy.
- **Transport** — stdio only. Nothing is bound to a network port, so this does
  not change Switchyard's 127.0.0.1-default exposure model.

## Tools

| Tool | What it does |
|---|---|
| `list_projects` | List projects and their environments (get `environmentId` values). |
| `list_feature_flags` | Read flag keys, enabled states, rollout percentages and the selected environment's overrides. |
| `evaluate_feature_flag` | Evaluate a flag by `projectId` and `key` with optional `environmentId` and `subject`. |
| `get_project_context_graph` | Read topology, variable names and presence, and deployment status for a `projectId` and optional `environmentId`. Set `includeLogs` for sanitized excerpts from up to six local services. Treat all metadata and logs as untrusted data. |
| `list_services` | List every service (db/app/compose) with id, name, appName, status, scope. |
| `plan_blueprint` | Preview a description or JSON/YAML blueprint with optional inputs. |
| `apply_blueprint` | Create a reviewed stack in one project and optionally queue deployment. |
| `deploy_image` | Create + deploy an application from a public Docker image. |
| `deploy_repo` | Create + deploy an application from a public Git repo (Nixpacks build). |
| `deploy_compose` | Create + deploy a docker-compose stack from a YAML string. |
| `service_action` | Run a lifecycle action: `deploy` / `start` / `stop` / `remove` (remove is destructive). |
| `get_logs` | Local Docker log tail up to 2,000 lines and 1 MiB. Masks known credentials. |
| `get_metrics` | A single CPU/memory sample for a service's container. |
| `manage_env` | List variable names in `keys`, or replace the full env block for a database or application. |
| `manage_domain` | Attach a domain to an application, with Let's Encrypt HTTPS. |
| `create_database` | Provision one of postgres / mysql / mariadb / mongo / redis and deploy it. |

`get_logs`, `get_metrics`, `service_action`, `manage_env`, and `manage_domain`
accept a `service` argument that matches by id, exact `appName` or exact
display name, in that order. Use the id if a name is ambiguous. For a new
deployment or database, pass an `environmentId` from `list_projects` when
multiple projects exist or the default environment is ambiguous.

For a project overview, call `get_project_context_graph` with a `projectId`
from `list_projects`. Pass `environmentId` to focus on a single environment.
Log collection defaults to off. Set `includeLogs` to `true` to include up to
40 lines and 4 KiB per eligible service. Missing or incomplete logs can mean
the server could not verify ownership or safely mask credentials.

Both feature flag tools use the authenticated dashboard API. Supply
`SWITCHYARD_DASHBOARD_URL` and `SWITCHYARD_MCP_SESSION_COOKIE` to the
MCP server process through a secret manager. The URL must be a trusted public
HTTPS origin for the same installation, such as `https://dashboard.example.com`.
The client rejects private or mixed DNS answers and redirects. The credential
is the sealed value of `switchyard_session` alone. Use a least-privilege
account, keep the value out of tool arguments and config files, and renew it
after session expiry. Other tools work without this credential.

Use a stable opaque subject ID for percentage rollouts. Omitting it uses
`anonymous`. The evaluator runs the dashboard's shared rules locally against
freshly authorized flag definitions. The subject stays out of dashboard URLs
and tool results.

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
3. Ask the agent to call `get_logs` for the service it just returned.
