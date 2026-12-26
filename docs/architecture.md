# Architecture

This doc explains how **Switchyard** — the Next.js dashboard in [`dashboard/`](../dashboard/) — is put together: the backend-for-frontend over the Dokploy API, the unified service model, Server Actions, live logs and metrics, and the canvas. It is written for contributors changing dashboard code and for operators deciding how to deploy it. For installing the stack see [Getting started](getting-started.md); for using the features see the [Dashboard guide](dashboard-guide.md); for the Dokploy install scripts see [Launch tooling](launch-tooling.md).

Naming, used consistently below: **Switchyard** is this dashboard app; **Dokploy** is the upstream PaaS it drives.

## System overview

Switchyard is a Next.js 16 (App Router) server that sits between the browser and two upstream APIs. The browser never talks to Dokploy or Docker directly:

```mermaid
flowchart LR
    browser["Browser<br/>(React client)"]
    bff["Switchyard BFF<br/>Next.js server, :3001"]
    dokploy["Dokploy API<br/>:3000"]
    engine["Docker Engine API<br/>DOCKER_SOCKET"]
    workloads["Swarm services /<br/>containers"]

    browser -->|"pages · Server Actions · SSE"| bff
    bff -->|"session cookie + JSON<br/>project.all, postgres.one, ..."| dokploy
    bff -->|"dockerode: logs + stats"| engine
    dokploy -->|"deploys / manages"| workloads
    engine -.->|"reads logs & stats of"| workloads
```

- **Control plane** (create, deploy, configure, destroy): the BFF calls Dokploy's RPC-style HTTP endpoints (`project.all`, `<engine>.one`, `application.create`, ...) from [`src/lib/dokploy.ts`](../dashboard/src/lib/dokploy.ts).
- **Data plane** (live logs and metrics): the BFF reads the Docker Engine API directly via [`src/lib/docker.ts`](../dashboard/src/lib/docker.ts) — the same engine the Dokploy stack runs on.

**Deployment topology.** Switchyard runs either from source (`npm run dev`, dev mode) or — the default the [CLI](cli.md) sets up — as a container built from [`dashboard/Dockerfile`](../dashboard/Dockerfile) (Next.js standalone output). The container joins `dokploy-network` and reaches Dokploy by service DNS (`DOKPLOY_URL=http://dokploy:3000`, so the host-published port is irrelevant), mounts `/var/run/docker.sock` for the data plane, and publishes 3001 on **127.0.0.1** unless explicitly exposed. `/api/health` reports liveness; `/api/health?deep=1` additionally proves the container → Dokploy sign-in path — the CLI gates on it after every (re)create.

One subtlety in container mode: Dokploy's auth layer (better-auth) validates the `Origin` header against its *host-facing* origins, so the service-DNS URL is rejected (`403 INVALID_ORIGIN`). The BFF therefore sends a configurable origin — `DOKPLOY_ORIGIN`, which the CLI sets to `http://localhost:<dokploy-port>` — while still connecting over service DNS. In dev mode `DOKPLOY_ORIGIN` is unset and the origin defaults to `DOKPLOY_URL`, the previous behavior.

## Why a backend-for-frontend

The BFF exists so that credentials never reach the browser. [`src/lib/dokploy.ts`](../dashboard/src/lib/dokploy.ts) is server-only:

- **Per-user session sign-in.** The user's `/login` POST goes to Dokploy's `/api/auth/sign-in/email`; the returned Dokploy cookie is trimmed to its `name=value` pairs and sealed inside the encrypted Switchyard session cookie (see the security model below). The raw Dokploy cookie and the user's credentials never reach the browser.
- **Request wrapper.** Every call goes through `request()`, which reads the current user's Dokploy cookie from the request context (`next/headers`) and sends JSON with `cache: "no-store"`, so Next never caches Dokploy responses. On a `401` the user's Dokploy session has expired and they are redirected to `/login` — there is deliberately no silent fallback to an admin session.
- **System probe.** The env admin credentials (`DOKPLOY_EMAIL` / `DOKPLOY_PASSWORD`) power only `ping()` behind `/api/health?deep=1`, so the installer can verify the container → Dokploy path before anyone has logged in.
- **Upgrade path.** Dokploy also supports an `x-api-key` token, gated behind the member `canAccessToAPI` permission. Switching to it means changing only `request()`; no caller is touched.

## Data model and service listing

Dokploy nests everything under **project → environment → services**. Switchyard flattens that into one union type (in `dokploy.ts`):

```ts
type Service = Database | Application | ComposeService; // discriminated on `kind`
```

All three share `ServiceBase`: id, name, `appName` (the Swarm service name), status (`idle | running | done | error`), project/environment scope, docker image, raw env block, CPU/memory limits, replicas. Databases add engine-specific fields (credentials, external port); applications add source, domains and deployment history; compose adds the compose file.

Databases come in five engines — `postgres`, `mysql`, `mariadb`, `mongo`, `redis` — and every Dokploy database endpoint keys on `<engine>Id` (`postgresId`, `mysqlId`, ...), which `idKey()` derives.

`loadWorkspace()` assembles the whole workspace from a single tree fetch:

1. `project.all` returns the project/environment tree, but with nested service objects **trimmed down to their ids**.
2. `collectIds()` flattens the tree into per-service refs, each carrying its project/environment scope.
3. Each ref is **enriched in parallel** (`Promise.all`) via the matching detail endpoint: `<engine>.one` for databases, `application.one` for apps, `compose.one` for compose stacks.
4. The three lists are merged, sorted by name, and returned together with the project tree.

This is a deliberate N+1 fan-out — one detail request per service — which is fine at dashboard scale and keeps the client dumb: [`src/app/page.tsx`](../dashboard/src/app/page.tsx) calls `loadWorkspace()` and hands `services`, `projects`, and a variable-reference graph to the client-side `Workspace` component.

`page.tsx` exports `dynamic = "force-dynamic"`, so the page is rendered per request from live Dokploy state (verified against the bundled Next 16 docs: `force-dynamic` forces request-time rendering). If `loadWorkspace()` throws — Dokploy down, bad credentials — the page renders an inline error panel showing the message and pointing at `DOKPLOY_URL` / `DOKPLOY_EMAIL` / `DOKPLOY_PASSWORD` in `.env.local` instead of crashing.

## Server Actions and refreshing

All mutations live in [`src/app/actions.ts`](../dashboard/src/app/actions.ts), a `"use server"` file — every export is a Server Function that client components call directly (Next 16 calls these Server Functions; "Server Actions" is the familiar name). Two wrappers give every action the same shape:

- `wrap(fn)` runs the mutation and normalizes failures into `{ ok: false, error }` — so tabs and menus render errors inline instead of tripping error boundaries.
- `wrapId(fn)` does the same but returns the created service's id, so the UI can immediately open its drawer.

Components call them through [`src/lib/client-actions.tsx`](../dashboard/src/lib/client-actions.tsx). After every change it calls `refreshWorkspace()`: the open workspace fetches `/api/workspace` at once, and again a moment later, because Dokploy starts a deployment only after it has answered. An action that a component calls directly needs that call too.

Actions don't call `revalidatePath()`, and nothing calls `router.refresh()` while the workspace is open. If the address changes during such a reload, for example because of a click on another tab, Next.js can leave the page frozen.

The action surface, one line each:

| Group | Actions |
|---|---|
| Quick deploy | `quickDeployDatabaseAction` (random name + password, latest engine version, then deploy), `quickDeployImageAction` (Docker image), `quickDeployRepoAction` (public Git repo, built with its Dockerfile or with Nixpacks), `quickDeployGithubAction` (GitHub App, including private repos), `createComposeAction` (starter YAML) |
| Lifecycle | `lifecycleAction` / `appLifecycleAction` / `composeLifecycleAction` — `deploy`, `start`, `stop`, `remove` (compose maps `remove` to Dokploy's `compose.delete`) |
| Settings | `updateDatabaseAction` (reloads the container when image/resources/port change), `updateApplicationAction` (optional redeploy), `saveComposeFileAction` |
| Env vars | `saveEnvironmentAction` (databases), `saveApplicationEnvAction`, `saveComposeEnvAction` |
| Domains | `createDomainAction` — `domain.create` with `https: true` and Let's Encrypt; app quick-deploys additionally call `ensureAutoDomain` to mint a public URL automatically (see below) |
| Projects | create/rename/remove project and environment |

Quick deploys route through `resolveTargetEnv()`: if no environment is picked and none exists, it creates a default "My Project" (Dokploy auto-creates its default environment) and deploys there.

**GitHub App sources.** `GithubDeployModal` lists Dokploy's installed GitHub providers, their accessible repositories (including private ones), and branches. `quickDeployGithubAction` creates an application and calls `application.saveGithubProvider` with the chosen installation/repository/branch, root build path, and push trigger, then enables auto-deploy and deploys. Without an App, the modal links to Dokploy's Git-provider settings for creation/installation (requires a public callback), then offers Refresh. The separate public clone-URL flow needs no App; see the [operator flow](dashboard-guide.md#deploy-from-a-git-repository).

### Auto-URL: a public URL on app deploy

`quickDeployRepoAction` / `quickDeployImageAction` / `quickDeployGithubAction` attempt to mint a reachable URL right after kicking off the deploy, so an app has a Public URL with no manual DNS. `ensureAutoDomain()` (in `dokploy.ts`) is gated on the `SWITCHYARD_HOST_IP` env var — detected by the CLI on Linux where Dokploy's Traefik owns 80/443. Its logic:

1. Prefer Dokploy's built-in `domain.generateDomain`, which returns `<name>-<hex>-<dashed-IP>.sslip.io` on newer versions or a traefik.me host on older versions. A recognized generated candidate uses the current `SWITCHYARD_HOST_IP` even if Dokploy's saved address is stale, unless `SWITCHYARD_HOST_IP` is a private address and Dokploy's is public. sslip.io uses Let's Encrypt; traefik.me uses its shared certificate (`certificateType: "none"`).
2. Fall back to `<name>-<hex>-<dashed-IP>.sslip.io` with a real Let's Encrypt cert when Dokploy can't produce a usable host. The prefix is capped to keep the DNS label within 63 characters.

It is idempotent — if the app already carries a recognized auto domain it returns that host instead of creating a second one, leaving stale saved hosts for explicit repair — and best-effort: a failure to mint the URL never fails the deploy (the app is just left domain-less). The minted domain is created with HTTPS, so the Overview tab elects it as the Public URL. Without `SWITCHYARD_HOST_IP` (Docker Desktop and a default manual/dev setup), deploy-time auto-URL is a no-op. The separate **Generate URL** action in Networking uses `generateHostFor()` to attach an HTTP `.localhost` domain on the selected port instead. Routing still needs a proxy; CLI/desktop installs support opt-in local ingress (`switchyard local-ingress up`, default HTTP port `8080`).

The CLI refreshes automatic host IPs on every Linux `up`, trying cloud metadata
before host-interface detection. An explicit flag/config value takes precedence,
and a private address never replaces a stored public one.
`SWITCHYARD_HOST_IP` participates in the container config hash, so an IP change
replaces the dashboard container while an unchanged IP leaves it running.

Overview and Networking compare the current host IP with IPs embedded in
recognized auto domains. Their explicit bulk repair re-reads the signed-in
user's project tree and service details, excludes remote servers, and patches
only each matching domain's `host` through Dokploy's `domain.update` API.
Other routing fields are preserved. The same action updates Dokploy's stored
server IP through its authenticated settings API so subsequent generated
domains use the current address. An arbitrary sslip.io/traefik.me suffix alone
is insufficient to mark a domain for repair; legacy dotted fallback hosts
must also match the service's stored app name.

Dokploy applies application routing in `domain.update`. Compose routing lives
in container labels and takes effect on the stack's next deployment. The
repair identifies affected Compose stacks for the operator to redeploy; it
does not silently rebuild them. See the upstream [domain router](https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/domain.ts)
and [Compose builder](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/builders/compose.ts).

## Live logs and metrics

Dokploy streams logs and stats to its own UI over WebSockets. Switchyard does not reverse-engineer that transport — the BFF runs on the same host as the Docker engine, so it reads containers directly through the Docker Engine API ([`src/lib/docker.ts`](../dashboard/src/lib/docker.ts), using `dockerode`). Logs reach the browser as Server-Sent Events (SSE); for metrics, it asks every 5 seconds.

**appName → container mapping.** A Dokploy service's `appName` is the prefix of its Swarm task container name. `findContainerId()` lists running containers filtered by name, prefers one whose name actually starts with the `appName`, and falls back to the first match.

**Logs** ([`/api/services/logs`](../dashboard/src/app/api/services/logs/route.ts)): `followLogs()` attaches to `container.logs()` with `follow`, `stdout`, `stderr`, `timestamps`, and a tail of 300 lines. Docker multiplexes stdout and stderr onto one stream, so the raw stream is **demuxed** via `container.modem.demuxStream()` into a single `PassThrough`. The route strips each line's leading RFC 3339 timestamp into a `ts` field and emits `data: {"ts","text"}` events. If no container is running, it sends a single placeholder line instead of erroring.

**Metrics** ([`/api/services/metrics`](../dashboard/src/app/api/services/metrics/route.ts)): `readServiceStats()` reads one sample from every running container of the service, adds them up and answers with JSON: `{status, sample, containers}`. CPU% is the usage delta over the system delta scaled by online CPUs, memory is usage minus page cache. `status` tells "not running" and "unavailable" apart. A sample is reused for 4.5 seconds.

The plumbing for logs lives in [`src/lib/sse.ts`](../dashboard/src/lib/sse.ts): SSE headers, line-buffering of the source stream, and teardown — the Docker stream is destroyed when the source ends/errors or when the client disconnects (`request.signal` abort), so closing a drawer tab detaches from the engine.

Both routes export `runtime = "nodejs"` (dockerode needs Node APIs) and `dynamic = "force-dynamic"`. On the client, `LogsTab` is a plain `EventSource` consumer with a capped buffer (trimmed from 2000 back to 1500 lines), client-side filtering and stick-to-bottom scrolling. `MetricsTab` asks while it is visible, and shows the last five minutes in Recharts area charts.

**`DOCKER_SOCKET`.** The socket path defaults to `/var/run/docker.sock` and can be overridden with the `DOCKER_SOCKET` env var. CLI/desktop-managed dashboard containers mount this socket automatically. For a dashboard run manually/from source on Windows, Docker Desktop exposes the engine on a named pipe instead — set:

```dotenv
DOCKER_SOCKET=//./pipe/docker_engine
```

## Observability persistence and alerts

Live data (above) is gone when a tab closes. For durable history and
crash-loop alerting Switchyard persists to a dedicated **`switchyard-metrics`
Postgres**, provisioned by the CLI on `dokploy-network` (`--endpoint-mode dnsrr`
on Linux, via [`scripts/switchyard-store-up.sh`](../scripts/switchyard-store-up.sh)).
The dashboard reaches it by service DNS through `SWITCHYARD_STORE_URL`, whose
password is generated once (CSPRNG) into the CLI config and folded into the
container config-hash so `up` stays idempotent. When the URL is unset (dev
mode), persistence is simply off and live behaviour is unchanged.

- **Store** ([`src/lib/store.ts`](../dashboard/src/lib/store.ts), `pg`): creates
  its tables on first use (`metric_samples`, `log_lines`) and exposes
  write/time-range-query/prune functions. Store errors are logged once and
  swallowed, never surfaced to the render path.
- **Collector** ([`src/lib/collector.ts`](../dashboard/src/lib/collector.ts)): a
  lazy singleton started on first workspace render (`ensureCollector()` in
  `page.tsx`). Every interval it samples stats and tails logs for *all* known
  services — tab open or not — writes rollups, and feeds a crash-loop detector.
- **History API** ([`/api/services/metrics/history`](../dashboard/src/app/api/services/metrics/history/route.ts)):
  queries rollups over a time range; `MetricsTab` seeds from it (so history
  survives a closed drawer) and offers a range selector, falling back to
  live-only when the store is off.
- **Alerts**: the crash-loop detector ([`src/lib/crash-loop.ts`](../dashboard/src/lib/crash-loop.ts))
  fires when a service Dokploy expects up is missing/restarting/dead (or its
  Docker RestartCount climbs) for N consecutive samples. Delivery reuses
  Dokploy's **existing** notification channels: `notification.all` yields the
  configured webhook (Slack/Discord/Telegram/Mattermost/Lark/Teams/custom) and
  sends a POST to the vetted public address. The collector blocks private or
  mixed DNS results, routing header overrides and redirects. Use an HTTPS
  webhook with a publicly resolvable hostname for crash-loop alerts.

## Server-side variable references

Managed database references such as `${{Postgres.DATABASE_URL}}` resolve on the server when saving service variables and immediately before a Switchyard deploy/redeploy. Lookup is restricted to services in the consumer's project and environment; either the display name or Dokploy `appName` matches case-insensitively. Variable names remain case-sensitive. Unknown or ambiguous names block saving/deployment with an actionable list of available names, never credential values. A name that no longer matches exactly one service falls back to the app name it stood for when the variables with the reference were last saved, so renaming a service does not break references to it. Every service remembers this for its own references, also when another service refers to its variables. Every referenced service must be visible to the current Dokploy user. A missing or inaccessible target blocks resolution, even if the consumer still has an earlier runtime value. The [dashboard guide](dashboard-guide.md#managed-database-references) lists the generated variables for each engine.

**Why Switchyard resolves them.** In Dokploy v0.30.10, [`prepareEnvironmentVariables()`](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/docker/utils.ts#L431-L487) handles `${{project.X}}` and `${{environment.X}}` from the corresponding shared env block. Other tokens are looked up as literal keys in the current service's env: `${{postgres-zd9k.DATABASE_URL}}` means a key named `postgres-zd9k.DATABASE_URL`, not a lookup of another service. Managed databases do not automatically export the requested connection variables. Translating a display name to `appName` alone therefore cannot fix the deployment failure. Switchyard resolves cross-service references and retains project/environment reference support without publishing database credentials into shared project/env variables or expanding permissions.

**Persistent source and runtime env.** Dokploy's [deploy schema](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/db/schema/application.ts#L402-L410) has no per-deployment environment override. Its [queued application worker](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/services/application.ts#L170-L222) reads application state after the API request returns. Temporarily replacing env and restoring it after the deploy API call would race that worker. Switchyard instead stores both representations in the service's existing Dokploy env field:

- The runtime assignments contain the resolved values required by Dokploy and the deployed container. This deployment state necessarily includes derived database credentials.
- A versioned metadata comment beginning `# switchyard:reference-source:v1:` preserves the user's original raw text, including references, comments, and formatting, plus a checksum of the materialized assignments and of each filled-in value, the app name behind each referenced service name, and a checksum of the comment itself. Generated credentials are not substituted into this authored source. The comment is metadata, not encryption; literal secrets originally authored by the user remain sensitive.
- The Variables editor and other source consumers read the preserved raw text. The usual ownership checks, explicit environment reveal, and workspace secret redaction still apply. Resolver errors expose names only.
- A checksum mismatch means the runtime assignments were edited outside the dashboard, for example with `switchyard variables set`, the MCP server, or Dokploy's own page. Switchyard checks the current text for unchanged references. A reference comes back only for a variable whose filled-in value is unchanged; every other value comes from the current text, never from the comment. The next save or deploy writes a new comment. An unreadable comment blocks use of those values as source. If the comment is removed entirely, there is no longer any record of the references.

This is durable across dashboard restarts and does not depend on restoring env after a deployment request. Database credentials are fetched again before each Switchyard deploy/redeploy. Direct Dokploy and webhook deployments use the last stored runtime snapshot; refreshing references on those paths would require integration into Dokploy's worker. Resolved values do not establish network reachability: the consuming workload must still be able to reach the database's private endpoint.

Assignments using only native project/environment/self references retain their original tokens after validation, preserving Dokploy's single-pass behavior and shared-variable updates. Only assignments that depend on another service are materialized. Native vault references and Dokploy-injected names (such as `POSTGRES_PASSWORD`, a Compose service's `APP_NAME` and `COMPOSE_PROJECT_NAME`, and the preview-only `DOKPLOY_DEPLOY_URL`) remain delegated to Dokploy, including its engine/preview availability rules. A raw database component containing literal `${{` is refused with a value-free error because Dokploy would reinterpret it; the URI-encoded connection URL can represent those credentials safely.

[`database-reference-variables.ts`](../dashboard/src/lib/database-reference-variables.ts) derives the standard variables using the existing URI builder, which encodes credentials and database names, uses private ports, and includes Mongo's `authSource=admin`. Postgres exposes a public URL only when both an external port and a host address are available. Colocated tests cover all five engines, URI encoding, empty credentials, and public endpoint availability. The [operator checklist](dashboard-guide.md#verify-database-references-on-a-dokploy-host) covers host-level deployment and credential rotation.

## Canvas: variable references and layout persistence

The Railway-style canvas ([`src/components/canvas/FlowCanvas.tsx`](../dashboard/src/components/canvas/FlowCanvas.tsx), built on React Flow / `@xyflow/react`) renders services and [AI model nodes](ai-nodes.md). Arrows point from consumers to dependencies.

**Reference graph** ([`src/lib/service-references.ts`](../dashboard/src/lib/service-references.ts)). The pure parser reads `${{ServiceName.VAR}}` tokens from env assignment values, excluding comments. Display names and app names resolve case-insensitively within the source's project and environment, and a renamed service is found by the app name of the last save. The graph groups variables into one solid arrow per consumer/target pair, ignores self references, and reports missing or ambiguous targets as node warnings.

**Inferred fallback.** `inferEdges()` checks for a service's `appName` or `name` longer than two characters in environment values, ignoring case, comments and explicit reference tokens. The graph adds one dashed arrow per pair only when no explicit reference exists. Inference stays within the source's project and environment, but substring matches can still produce false positives.

**Flow & Health** uses [`buildCanvasFlow()`](../dashboard/src/lib/canvas-flow.ts) to classify connections by variable names and service roles. Service wires reflect both endpoints' runtime, deployment and configuration state. Explicit AI links match a service and model in the same project and environment. Their health comes from the model's latest discovery probe. The canvas and panel share this graph. Connection details show the type, health, reason and referenced variable names without exposing values.

Service references in the graph come from the authored source. [Server-side reference resolution](#server-side-variable-references) separately validates target variables and supplies deployment values. The graph does not prove runtime connectivity. Colocated Vitest tests cover parsing, scope, warnings, explicit precedence, inferred deduplication, and self references.

**Default layout.** Nodes are grouped by `project / environment` ([`src/lib/canvas-auto-layout.ts`](../dashboard/src/lib/canvas-auto-layout.ts)). Within a group, services stand in columns from left to right, so that the arrows point to the right. The groups are packed next to and below each other to fit the shape of a screen.

**Layout persistence.** `FlowCanvas` stores positions in the browser's `localStorage` under `switchyard:positions:v2`. Dokploy receives no layout data.

- `buildNodes()` applies saved positions over the computed defaults. AI nodes can also have a default position in the dashboard's node store.
- When a drag ends, the browser updates the dragged nodes and prunes deleted entries against the full workspace, including projects hidden by filters. Dragging an AI node with edit access also updates its stored default.
- When fresh server data arrives (services added/removed, statuses changed), an effect rebuilds nodes and edges while carrying over the in-session positions, so a background refresh never scatters the layout.

Clicking a service node or grid card opens the service drawer. Clicking a model node opens the AI node dialog.

### Service Overview

The drawer's [Connections diagram](dashboard-guide.md#service-connections) shows likely data flow through one service. For example, a model can supply a worker that writes to a database. The project canvas points from that worker to both dependencies.

[`buildServiceWireDiagram()`](../dashboard/src/lib/service-wire-diagram.ts) combines public domains, service references, AI links, mounts and [integration hints](../dashboard/src/lib/service-integration-hints.ts) from recognized variable names. Within the same project and environment, retained [Wire Bus routes](../dashboard/README.md#wire-bus-and-compute-routing) take precedence over inferred directions for the same peer. The diagram uses route metadata without message bodies or variable values. Inferred links are hints, even when both services are healthy.

[`ServiceWireDiagram`](../dashboard/src/components/service/ServiceWireDiagram.tsx) tracks pan, zoom and node offsets in the drawer. Moving a node updates its wire endpoints as you drag. Changing services or fitting the diagram clears those adjustments. The saved canvas layout and service configuration stay unchanged.

## Engine metadata

[`src/lib/engines.ts`](../dashboard/src/lib/engines.ts) holds per-engine display and provisioning metadata (`ENGINE_META`): label and short label, Docker image base plus a curated version list, an accent color, `hasDatabaseName` / `hasUser` flags (Redis takes neither; Mongo takes no database name), and the default in-container port. It feeds:

- **Quick deploy** — new databases get `${image}:${versions[0]}` (the newest listed version).
- **Settings** — the version dropdown offers exactly the curated tags.
- **Connection strings** — [`src/lib/connection.ts`](../dashboard/src/lib/connection.ts) builds the *internal* URL as `appName:defaultPort`, since other services reach a database by its Swarm service name on the overlay network. A configured `externalPort` is published on the **host**, so it is deliberately not used in the internal string.

## Service drawer

[`src/components/service/ServiceDrawer.tsx`](../dashboard/src/components/service/ServiceDrawer.tsx) shows kind-specific tab sets:

| Kind | Tabs |
|---|---|
| Database | Overview · Variables · Volumes · Metrics · Logs · Console · Backups · Settings |
| Application | Overview · Variables · Deploy · Build · Networking · Deploys · Schedules · Volumes · Metrics · Logs · Console · Settings |
| Compose | Overview · Variables · Networking · Deploys · Compose · Volumes · Metrics · Logs · Console · Settings |

**Data** is inserted after **Overview** for databases whose engine is `postgres` or whose image contains `postgres`, and compose stacks with an `image:` value containing `postgres` (case-insensitive).

Metrics and Logs tabs are keyed by `appName` and mount their `EventSource` only while active.

## Security model — per-user Dokploy login

Every route, Server Action, and SSE stream is gated by [`src/proxy.ts`](../dashboard/src/proxy.ts) (Next 16's successor to the `middleware` file convention). The allowlist is `/login`, `/api/health` (the installer's probe), and static assets; everything else requires a valid Switchyard session — pages get a 302 to `/login`, API routes and Server Actions get a 401.

Every method except `GET`, `HEAD` and `OPTIONS` needs evidence of a same-origin request. The proxy and the environment duplication route reject cross-site and same-site requests, malformed origins and requests missing both `Sec-Fetch-Site` and `Origin` with a 403. A browser's `Sec-Fetch-Site: same-origin` works even when a reverse proxy rewrites the host. If the fetch metadata is missing or `none`, clients must send an HTTP(S) `Origin` matching the request URL, `Host` or first `X-Forwarded-Host`. Reverse proxies should overwrite client-supplied forwarding headers. A `GET` route must never change service state.

Sessions work like this: the user signs in at `/login` with their **own Dokploy account**; the BFF forwards the credentials to Dokploy's `/api/auth/sign-in/email` and seals the returned Dokploy session cookie inside an AES-256-GCM-encrypted, HttpOnly, SameSite=Lax Switchyard cookie (key: `SWITCHYARD_SESSION_SECRET`, seeded by the CLI). Each request THAT user makes rides their own Dokploy session (`request()` → `userCookie()`); on a Dokploy 401 the user is bounced to `/login`. The env admin credentials serve only the `/api/health?deep=1` probe and the explicit background collector context, never user requests.

The dashboard cookie is `Secure` when the first `X-Forwarded-Proto` value is `https` (case-insensitive), or `SWITCHYARD_ASSUME_HTTPS` is `1`/`true`. The CLI exposes the opt-in as `switchyard config set assumeHttps true`; it is off by default so plain HTTP localhost installs keep working. Login, signup, logout and expired-session clearing share the same policy; cookie deletion preserves the path, HttpOnly, SameSite and Secure attributes. Electron always connects directly over HTTP to `127.0.0.1`, so its auto-login cookie omits `Secure` regardless of the HTTPS opt-in. The desktop envelope format and seven-day lifetime are unchanged.

Logout opens a valid envelope and posts its own Dokploy cookie to better-auth's `/api/auth/sign-out`, with one three-second deadline across origin retries. It evicts that session's SHA-256-keyed app-name cache entries even on failure, then expires the browser cookie and redirects to `/login`. Errors are logged generically, without tokens or response bodies. Successful revocation makes copied envelopes fail the existing per-request Dokploy validation with a 401 on sensitive APIs. If revocation fails, only local sign-out is guaranteed. App-name caching never bypasses that validation: every request validates `project.all` before looking up cached names or touching Docker/the store.

> **Warning — a login gate is not TLS.** The dashboard speaks plain HTTP, and the drawer shows database passwords. What a login can do depends on the role that person has in Dokploy. The first account can do everything. Keep it bound to localhost (the default), or put an HTTPS reverse proxy in front before exposing it to any network you don't fully trust. See [Troubleshooting](troubleshooting.md) for network/exposure issues.

## Bundling note: `serverExternalPackages`

[`next.config.ts`](../dashboard/next.config.ts) opts `dockerode`, `docker-modem`, `ssh2`, and `cpu-features` out of server bundling:

```ts
const nextConfig: NextConfig = {
  serverExternalPackages: ["dockerode", "ssh2", "docker-modem", "cpu-features"],
};
```

`dockerode` pulls in `docker-modem` → `ssh2`, which ships a native asset that Turbopack cannot bundle. Since Switchyard only ever talks to the local Docker socket (no SSH transport), these stay runtime-external and are loaded with native Node `require` — which is precisely what `serverExternalPackages` does per the Next 16 docs.

## Configuration reference

| Env var | Default | Meaning |
|---|---|---|
| `DOKPLOY_URL` | `http://localhost:3000` | Dokploy base URL |
| `DOKPLOY_EMAIL` | — | Dokploy admin email (BFF sign-in) |
| `DOKPLOY_PASSWORD` | — | Dokploy admin password |
| `SWITCHYARD_ASSUME_HTTPS` | off | `1`/`true` forces Secure session cookies behind TLS proxies that omit `X-Forwarded-Proto`. Leave off for plain HTTP installs. |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket; `//./pipe/docker_engine` on Windows |
| `SWITCHYARD_HOST_IP` | — | Host public/advertise IP. When set, app quick-deploys attempt an auto-URL (traefik.me / sslip.io) with no DNS. Unset = deploy-time auto-URL disabled; Generate URL uses HTTP `.localhost`. The CLI detects it on Linux. |
| `SWITCHYARD_STORE_URL` | — | Postgres URL for durable metrics/logs. Unset = persistence off (dev). Set by the CLI to the `switchyard-metrics` service. |
| `SWITCHYARD_ALERTS` | on | Crash-loop alerting; `0`/`false`/`off` disables it. |
| `SWITCHYARD_ALERT_NOTIFICATION` | first | Which Dokploy notification channel to alert through (name or id). |
| `SWITCHYARD_ALERT_RESTART_THRESHOLD` | `3` | Consecutive unhealthy samples before a crash-loop alert fires. |
| `SWITCHYARD_COLLECT_INTERVAL_MS` | `20000` | Server-side collector sampling interval. |

Set them in `dashboard/.env.local` (template: `dashboard/.env.example`). The dev and prod servers both bind port **3001** (`next dev -p 3001` / `next start -p 3001`), since Dokploy owns `:3000`.
