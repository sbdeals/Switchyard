# Railway changelog parity in Switchyard 1.0

The [gap audit](../RAILWAY_GAP_AUDIT.md) compared Switchyard 1.0 Unified
(`c2f1593`) with the [Railway changelog](https://railway.com/changelog)
through **December 25, 2026**. It covered releases from 2025 and 2026,
including #0320 *Railway Websites & RailQL*, #0321 *Railway Express* and
#0322 *2026 in review*.

| Changelog milestone | Where to find the corresponding workflow |
| --- | --- |
| August 28 and September 4 | Favorite projects in Projects & environments and complete references in Variables |
| October 1 and November 26 | Configure signed outbound deliveries in Project settings |
| October 16 | Filter Activity, compare a config file in Build and schedule commands in Settings |
| December 4 and 10 | Query project and service logs and monitor a running application |
| December 18 and 25 | Fork a preview in Duplicate environment and manage project feature flags |
| Everyday deployment workflows | Jump with the command palette and restore a retained image from Deployments |

The existing platform destinations and sidebar stay unchanged. Use the
palette to find a task, then review its details in the relevant drawer.

## Navigate and investigate

- **Cmd+K** on macOS or **Ctrl+K** elsewhere opens fuzzy search in the
  workspace. The SQL editor keeps its own shortcut. Type a project,
  environment or service name, or combine a service and tab such as
  `api logs`. Results show service state and environment. Available tabs
  include Overview, Deployments, Variables, Logs, Metrics and Settings.
  Use the arrow keys, Enter and Escape. The **?** shortcut guide includes
  the palette.
- Jump to Services, Workflows, Publisher, Ops, Backups, Stacks, Replay,
  Agent Workbench or Wire Bus. Quick actions open logs, Activity or keyboard
  help, toggle the theme, or ask for confirmation to deploy or restart the
  selected service.
- In **Projects & environments**, star a project to put it first in the list
  and prioritize it in the palette. The preference belongs to the signed-in
  user in this browser.
- **Open Activity** combines status pills, project and service selectors and
  text search over recent deployments. The feed refreshes while open.
- In **Project logs** or a service's **Logs** tab, focus the query field for
  syntax help. Try **Errors**, **5xx** or **Warnings**. You can save and
  remove up to eight custom filters per project in this browser. Only the
  query is saved, so keep credentials out of saved searches.

### Query examples

The RailQL-style syntax filters the lines available in the explorer.
Whitespace combines terms with AND. Existing time, source and level controls
still apply.

| Query | Matches |
| --- | --- |
| `@service:api @level:error` | Error lines from the API service |
| `@level:warn\|error status:>=500` | Warnings or errors with a status of 500 or higher |
| `status:4xx -health` | Client errors excluding lines containing health |
| `"request failed" /timeout\|retry/i` | A phrase and a case-insensitive regular expression |
| `worker queue` | Lines containing both words |

The browser reports invalid syntax inline and limits regex complexity to
keep filtering responsive during live tailing.

### Reference a variable

In **Variables**, type `${{` in a value or the raw editor. Use the arrows
and Enter or Tab to insert a suggestion, or Escape to dismiss it.
`${{shared.API_KEY}}` checks the environment before the project. Use
`${{project.API_KEY}}` or `${{environment.API_KEY}}` to select a scope.
Existing service links named `shared` retain their meaning.

The picker also offers accessible sibling exports such as
`${{Postgres.DATABASE_URL}}`. A warning identifies incomplete or unresolved
references. Previews mask values and credentials. A derived database host
and port can appear in a masked URI. The server rechecks references on save.

## Release and configure an application

### Roll back a release

Open **Deployments**, select an earlier successful deployment and choose
**Rollback**. Compare the current release with the target using the available
commit, image or deployment identifiers. Confirm to request a restore.
Switchyard rechecks access, history and the current release before sending
Dokploy the retained registry snapshot ID.

If no snapshot exists, choose another release or enable registry rollbacks
for future deployments. Switchyard will never substitute a fresh build of
the current branch. A restore leaves database contents and variables alone.

### Move live settings into version control

Open **Build → Config as code**. Copy or download a Switchyard or Railway
TOML or JSON file. Paste or upload a file in **Import**, or use **GitHub**
for a public repository. Review each change and select **Apply** to save
supported fields. Refresh a stale comparison before applying. Deploy
separately when ready. Review commands for secrets before sharing exports.

The mapping covers builder, Dockerfile path, watch patterns, start command,
Swarm health path and timeout, restart policy and retries, replicas and
cron. Build and pre-deploy commands are preview-only. The Swarm timeout is
per probe and the image needs curl. Dokploy applies changes through separate
calls, so refresh after an interrupted apply. Compose and database settings
offer read-only exports when portable watch patterns or replica counts are
available. See [Config as code](config-as-code.md) for schema, limits,
precedence and examples.

The [CLI](cli.md) can export and compare settings, and restore an application
with a retained snapshot.

```sh
switchyard config export --service api --format toml > switchyard.toml
switchyard config export --service api --format json > switchyard.json
switchyard config diff railway.toml --service api
switchyard rollback "$DEPLOYMENT_ID" --service api
```

### Schedule a command

In **Settings → Service cron**, enter five UTC fields such as
`0 3 * * 1-5`. Check the description and the next three run times in UTC
and local time. The same schedule is available as `deploy.cronSchedule`.

Dokploy's **Switchyard service cron** runs a saved copy of the explicit
start command with `sh` inside a running container. Choose a command that
can safely run alongside the application. Changing the start command
requires syncing the schedule. Use **Schedules** to pause it or review
execution history. Each tick requires an existing container.

### Monitor liveness

Open **Settings → Continuous health checks** on a local application. Test
a path such as `/health` to see latency and status. The server derives the
port from `PORT` or a configured domain and connects directly to a running
Swarm task's private address on `dokploy-network`. Only paths are accepted.
Probes never follow redirects. A 2xx response counts as healthy.

Editors can test a probe without advancing the incident counter. Owners
and admins can save a 15–3,600 second interval in 15-second steps, a
100–10,000 ms timeout and a threshold of 1–20 consecutive failures.
Choose alerting or opt into a restart. A restart requires a matching
service identity and Swarm version, with one attempt per incident and a
five-minute cooldown. A healthy response rearms the threshold. Check the
service header pill and Ops for status and history. These checks run
independently of deployment-time health checks.

## Manage a project

### Feature flags

Expand **Project settings → General → Feature flags**. Create a key, set a
rollout percentage, add environment overrides and preview a stable subject
ID. Global disable wins. Otherwise an explicit environment override wins,
then the project, key and subject determine the rollout bucket. Increasing
the percentage retains the earlier cohort. The default subject is
`anonymous`. Use flags for rollout decisions, never for authorization.

Copy the evaluated `SWITCHYARD_FLAGS` JSON snapshot into your application
configuration when ready. Flag edits do not rewrite running environments.
The authenticated API accepts
`GET /api/projects/{projectId}/feature-flags?environmentId=…&subject=…`.
Editors can create with POST, replace with PUT, toggle with PATCH or delete
with DELETE. Toggle and delete take `?key=…`.

The [MCP server](../mcp/README.md) provides `list_feature_flags` and
`evaluate_feature_flag`. Configure a trusted public HTTPS dashboard origin
in `SWITCHYARD_DASHBOARD_URL` and a dedicated least-privilege sealed session
in `SWITCHYARD_MCP_SESSION_COOKIE`. MCP evaluates the subject locally using
freshly authorized definitions.

### Outbound webhooks

Owners and admins can expand **Project settings → General → Outbound
webhooks**, choose events, enter a public HTTPS destination and signing
secret, add custom headers and send a test. The API lives at
`/api/projects/{projectId}/webhooks`. Header values and signing keys stay
write-only. Changing destinations requires replacing the key and replacing
or clearing the headers. Delivery validates and pins public addresses,
blocks private and metadata addresses, and refuses redirects.

The receiver should verify `x-switchyard-signature` against `sha256=`
followed by the lowercase hex HMAC-SHA256 of the exact
`x-switchyard-timestamp` value, a period and the raw UTF-8 request body.
The timestamp is in Unix seconds. Check freshness and compare the signature
before parsing or acting on the event.

The dashboard emits `rollback`, `preview.created` and `health.alert`.
A background observer detects `deploy.succeeded` and `deploy.failed` for
subscribed applications and Compose services, including deployments begun
outside the dashboard. It scans up to 24 hours back, bounded by subscription
time, and reserves each outcome before delivery. Delivery is best effort.
A CLI restore goes directly to Dokploy and bypasses the dashboard's
rollback-specific notification.

### Fork and retire a preview

In **Projects & environments**, duplicate an environment and choose
**Fork Preview (VPE)**. Select services, choose whether to copy variables,
and review the preflight before creating the fork. The optional PR or branch
label leaves the source branch unchanged. Choose 24 hours, 72 hours, seven
days or no expiry.

The selector and Projects list mark previews as **Preview** or **Expired**.
Expiry signals **manual teardown**. Open preview details to review the
resources and confirm teardown as an owner or admin. Switchyard checks
the recorded creation time, project, environment and forked service IDs,
protects production and default environments, and rechecks for new services
before removing the environment. Named volumes can survive service deletion.

## Self-hosted operations

- Set the dashboard collector's `DOKPLOY_EMAIL` and `DOKPLOY_PASSWORD` for
  scheduled health checks and deployment observation. The collector needs
  access to the relevant projects. Background jobs never borrow browser
  credentials.
- Configure `SWITCHYARD_STORE_URL` and a stable `SWITCHYARD_SESSION_SECRET`
  for persistent encrypted health policies, samples, webhook subscriptions
  and delivery reservations. Without the store these records last for the
  dashboard process only.
- Preserve the dashboard data volume for flag definitions and preview
  metadata. Files are scoped to the Dokploy installation, organization
  and project. The metadata directory sits alongside the agent key or
  under the dashboard's `data` directory.

## What Switchyard 1.0 already provided

The baseline already had the service canvas and grid, platform destinations,
Publisher rollback, deployment history and snapshot controls, deploy-time
health checks, monitoring, live logs, a recent deployment feed and keyboard
help. It also supported shared variables and service links, public GitHub
config previews, full environment duplication and comparison, scheduled
commands, workflow and backup schedules, inbound workflow webhooks, the
CLI and MCP. These workflows remain available alongside the new controls.

## Cloud features outside this release

| Railway offering | Self-hosted boundary |
| --- | --- |
| Monthly Free plan credits and linked Claude Platform billing | Operators manage hosting and provider accounts directly. |
| Railway Metal, global CDN, edge DDoS protection and domain registration | Operators choose infrastructure and edge providers. Publisher, Traefik and Cloudflared handle site and routing workflows. |
| Native iOS and Android apps | Switchyard provides responsive web navigation. |
| Enterprise SCIM provisioning and Workspace Billing Access Groups | Account provisioning and billing remain with the operator and identity provider. |
| Managed multi-region HA database clusters | Operators design and operate replication. Compose, Stacks, DR backups and point-in-time recovery support deployment and recovery. |
