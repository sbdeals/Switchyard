# Switchyard — dashboard

A Railway-style control plane for [Dokploy](https://dokploy.com). First milestone:
**managed databases** (Postgres, MySQL, MariaDB, MongoDB, Redis).

Built with Next.js 16 (App Router) + TypeScript + Tailwind v4 + Framer Motion.

## Navigation and motion

Owners and admins start in **Agent**. In **Settings → About → Default view**, choose
**Agent**, **Simple** or **Pro** to [save and open a view](../docs/dashboard-guide.md#choose-your-default-view)
in this browser on this device. The legacy **Simple** and **Pro** workspace
includes a **View settings** link. **Pro** exposes more of the toolbar, canvas
and advanced sections. **More tools** (Cmd+K or Ctrl+K) uses the
[command catalog](src/lib/platform/commands.ts) in both modes.

CSS in `src/app/globals.css` uses 120 ms for quick feedback, 180 ms for
reveals and 240 ms for panels and wire highlights. With
`prefers-reduced-motion: reduce`, CSS disables animation and transitions,
`MotionProvider` skips Framer Motion animations and canvas moves are immediate.

## Themes

Choose **Light**, **Dark**, or **System** beside Sign out (also available on the
login screen). Dark is the default. The choice persists in localStorage;
System follows live `prefers-color-scheme` changes. A small inline script in
the root layout sets the theme before paint. Blocked storage falls back to
dark on the next load while the current page's switcher still works.

Theme colors live in `src/app/globals.css`, with light overrides under
`[data-theme="light"]`. `src/lib/contrast.test.ts` checks the actual CSS token
values: body, muted, and subtle text must each reach WCAG AA's 4.5:1 on the
page, elevated, surface, hover, and code backgrounds. Code, logs, charts, and
the React Flow canvas/minimap use these tokens too.

Hard-coded color audit (run from `dashboard`):

```bash
rg -n '#[0-9a-fA-F]{3,8}\b|bg-black|text-white|bg-white' src/components
```

| Previous component colors | Replacement |
|---|---|
| `#0b0b10` in AppTabs, ComposeTabs, ConsoleTab, DataTab, LogsTab, ServiceDrawer, VariablesTab, VolumesTab, primitives | `--color-code-bg` |
| MetricsTab `#12121a`, `#34344a` tooltip | `--color-bg-elevated`, `--color-border-strong` |
| MetricsTab `#a06bff`, `#3ecf8e`, `#4a9eff`, `#f5a623`, `#ff5c5c` | `--color-brand`, `--color-ok`, `--color-info`, `--color-warn`, `--color-danger` |
| MetricsTab `#ffffff08`, DataTab white row stripe | `--color-chart-cursor` |
| QuickDeployMenu `#2dd4bf`, `#a78bfa` and their `1a` backgrounds | `--color-teal`, `--color-violet` and their `-soft` tokens |
| FlowCanvas `#a06bff`, `#ffffff2b`, `#0a0a0fcc` | `--color-brand`, `--color-canvas-dots`, `--color-canvas-mask` |

No hex colors remain in components. White text on purple action buttons,
white switch knobs, and translucent black modal backdrops are intentional in
both themes. Fixed database identity colors in `src/lib/engines.ts` remain
decorative icon/edge accents; application and compose accents use theme tokens.
Alpha variants of service accents use `color-mix` so CSS variables work too.

Run `npm test` with the dashboard's Vitest dev dependency. The Docker build
context excludes test files. The Compose round-trip test runs when the
Docker Compose CLI is available.

## How it works

The dashboard is a **backend-for-frontend (BFF)** over the Dokploy API:

```
browser ──> Switchyard (Next.js server) ──> Dokploy API (:3000)
            holds the Dokploy session,        projects / environments /
            never exposes it to the client     postgres|mysql|… resources
```

- **Auth**: users sign in at `/login` with their **own Dokploy account**. The
  BFF holds each user's Dokploy session cookie inside a sealed (AES-256-GCM)
  Switchyard session cookie; a proxy gate (`src/proxy.ts`) blocks every other
  route until it's present. The admin credentials in `.env.local` serve one
  purpose only: the `/api/health?deep=1` installer probe. Credentials never
  reach the browser.
- **Data model**: Dokploy nests a database under `project → environment`.
  `project.all` returns the tree (trimmed to IDs), so each database is enriched
  via `<engine>.one`. See `src/lib/dokploy.ts`.
- **Mutations**: create / deploy / start / stop / destroy run as Next.js Server
  Actions (`src/app/actions.ts`). The open page then fetches its data again
  (`src/lib/workspace-refresh.ts`).
- **Forms**: the settings of a service use `useFormValues()`
  (`src/components/service/primitives.tsx`). A field that nobody has touched
  follows the page, and typed text stays.

## Wire Bus and compute routing

Open **More tools → Wire Bus** in Workspace and choose a project. The inspector
refreshes every 10 seconds. **More tools → Compute Router** opens **Policy preview**
to check eligibility and available budget without a lease. Compare a
[privacy goal](../docs/ai-nodes.md#plan-hardware-and-privacy) to restrict the
preview to self-hosted workers (`local`) or check a cloud requirement. The
router declines `tee` and `policy` because worker records lack attestation
and reviewed retention terms. A preview leaves delivery rules unchanged.

**Safe Replay** rechecks the current project and environment grant, privacy rules,
and the receipt for the original destination. A second click on a recovered delivery
returns the existing receipt.

The dashboard uses the current user's Dokploy `project.all` grant. It assigns
the verified project ID as tenant ID and rechecks environment grants on every
request. An optional `environmentId` narrows the selected project. Status and
preview require a project grant even without a selector. All five endpoints
return uncached JSON. Writes require same-origin evidence at both the proxy
and handler. Reverse proxies should preserve the public host and scheme and
replace client-supplied forwarded headers.

POST bodies are limited to 128 KiB of UTF-8 JSON. Malformed or oversized bodies,
duplicate fields, and fractional or exponent-form estimates return HTTP 400.
Provide micro-USD as nonnegative decimal integers up to 9,007,199,254,740,991.

| Method and route | Input |
| --- | --- |
| `GET /api/wires/traces` | Query `projectId`, optionally `wireId`, `dataClass`, `status`, `limit` (1–100, default 50). Counts cover all matching retained records. |
| `GET /api/wires/traces` for Overview | Query `projectId`, `environmentId` and `connectionsFor` (service ID) without trace filters. Returns distinct routes with source, target and topic in that scope. |
| `POST /api/wires/ingest` | JSON `{ wireId, envelope, targetNodeId?, estimatedCostMicroUsd?, preferredWorkerKind? }` up to 128 KiB. The target defaults to the wire ID and the estimate to zero. |
| `POST /api/wires/dlq/[envelopeId]/replay` | JSON `{ projectId }`. The server supplies the original envelope, classification, route request and destination. |
| `GET /api/compute-router/status` | Optional query `projectId`. Returns installation-wide telemetry without credentials or endpoints. |
| `POST /api/compute-router/route-preview` | JSON `{ projectId?, dataClass, estimatedCostMicroUsd, preferredWorkerKind?, privacyTier? }`. Requires an authorized workspace. |

Use the [v1 envelope contract](src/lib/wire-bus/types.ts) for intake. Provide opaque
identifiers and schema field names. Keep customer data out of keys and metadata.
The server issues the content ID, key version, redaction manifest and any replay
or failure fields. It fingerprints the original canonical JSON using a tenant key
and replaces the idempotency key with a stable digest. Traces and compute adapters
receive only the redacted projection. The `wire-v2` policy masks free text and
keeps only recognized schema fields and small operational numbers. An unknown
key masks its containing object so the key cannot leak in a JSON Pointer.
Trace and span IDs containing nine consecutive decimal digits are pseudonymized
within the tenant. Payloads may contain up to 4,096 JSON values at depth 32.
Producers must classify the first submission accurately and keep identifiers
opaque. Reusing a key with different data, schema, class or environment
conflicts even when sent over a different wire.

### Runtime and recovery

- Run one dashboard writer per storage directory. Mount a private persistent
  volume without symlinks at `SWITCHYARD_WIRE_BUS_DIR`. The default is a
  `wire-bus` directory beside the agent key, or `data/wire-bus` if unset.
  Keep custom volumes outside the checkout and inject secrets at runtime.
  Keep `SWITCHYARD_WIRE_BUS_SECRET` stable and backed up separately.
  The fallback is `SWITCHYARD_SESSION_SECRET`. A different key fails receipt
  verification. Back up the directory and preserve the Dokploy URL used for its namespace.
- An exclusive per-project lock covers receipt lookup through publication.
  Retry `WIRE_STORAGE_BUSY` (HTTP 503) with the same key. After an abrupt
  dashboard exit, stop all writers before removing an orphaned `.lock` file.
  The store ignores unpublished `.tmp` files. A damaged receipt or an older
  trace that violates the disclosure policy blocks the project. Preserve the
  original files and restore verified receipts before resuming delivery.
- A mode-0600 atomic file replacement publishes the trace, dead letter and
  downstream inbox receipt together. The default limit is 2,048 detailed traces
  per project and 256 transitions per trace. Replay expires 30 days after failure.
  Compaction retains deduplication evidence. At 16,384 receipts or when all
  detailed records are still active, new intake stops with HTTP 507.
- Workers start offline. A trusted server integration calls
  `getComputeRouter().registerWorker(worker)` or sends
  `getComputeRouter().heartbeat(workerId)` for a registered worker. Default IDs
  match the five worker kinds. Heartbeats expire after 15 seconds by default.
  Both private classes require local capacity, including on replay. Enroll
  only trusted local endpoints as local workers. Workers receive a redacted
  envelope. They have no authority to publish a downstream effect.
- Fencing tokens increase across every worker in a live router. Slots, fences
  and the installation budget reset on dashboard restart. `SWITCHYARD_COMPUTE_BUDGET_MICRO_USD` defaults to
  1,000,000. The default delivery records a local inbox receipt and charges the
  estimate. It makes no provider calls. A server-side `WireBusStore` can supply a
  synchronous `compute` adapter returning actual integer micro-USD. Any external
  business write needs its own idempotent receipt at the destination.

Run `npm test -- src/lib/wire-bus/stress-zero-leak.test.ts` for the deterministic
worker-loss and replay drill. It checks 1,000 inputs, including both private
classes, against synthetic local and cloud destinations. It also scans delivery
results and persisted receipts for the test canaries.

## Run locally

Dokploy must be running first (`make up` from the repo root).

```bash
cp .env.example .env.local   # then fill in DOKPLOY_EMAIL / DOKPLOY_PASSWORD
npm install
npm run dev                  # http://localhost:3001  (Dokploy owns :3000)
```

| Env var | Meaning |
|---|---|
| `DOKPLOY_URL` | Dokploy base URL (default `http://localhost:3000`) |
| `DOKPLOY_EMAIL` | admin email — used only by the `/api/health?deep=1` probe |
| `DOKPLOY_PASSWORD` | admin password — same single purpose |
| `SWITCHYARD_SESSION_SECRET` | signs/encrypts the session cookie (required) |
| `SWITCHYARD_ASSUME_HTTPS` | `1`/`true` forces Secure session cookies for TLS proxies that omit `X-Forwarded-Proto: https`; off by default for plain HTTP localhost installs |

See `.env.example` for the optional auto-URL (`SWITCHYARD_HOST_IP`) and
observability persistence/alerting (`SWITCHYARD_STORE_URL`, `SWITCHYARD_ALERT_*`)
variables.

## Layout

```
src/lib/dokploy.ts    Typed, server-only Dokploy API client + session auth
src/lib/engines.ts    Per-engine display metadata (versions, accents, fields)
src/lib/docker.ts     Server-only Docker API access (logs + stats) via the socket
src/lib/connection.ts Connection-string builder shared by card and drawer
src/app/actions.ts    Server Actions: create / lifecycle / save-env / create-project
src/app/api/services/logs    SSE: streams container logs
src/app/api/services/metrics JSON: the latest CPU/memory sample
src/app/page.tsx      Server component: fetches the live tree, renders the workspace
src/components/       Workspace, DatabaseCard, NewDatabaseDialog, StatusBadge
src/components/canvas Railway-style React Flow canvas (FlowCanvas, ServiceNode)
src/components/service Service drawer + tabs (Overview, Variables, Metrics, Logs)
```

## Logs & metrics

The BFF runs on the host with access to the Docker socket (the same one Dokploy
uses), so live logs and metrics come straight from the **Docker API** — a
service's `appName` maps to its Swarm task container. Logs arrive as
Server-Sent Events (`/api/services/logs`), and the Metrics tab asks
`/api/services/metrics` every 5 seconds; no Dokploy WebSocket reverse-engineering
needed. `dockerode` is kept out of the
bundle via `serverExternalPackages` in `next.config.ts`.

## Status

A unified **Service** model (`database | application | compose`) renders every
deployable on one canvas. See `src/lib/dokploy.ts` (`listServices`).

- [x] **Databases** (5 engines): one-click deploy (auto name/password/latest
      version), editable Settings (rename, version, port, CPU/memory), connection
      string, env editor
- [x] **Applications** deploy from a Docker image or a Git repo. See the
      source in Overview and manage domains and auto-SSL in **Networking**.
      The drawer also includes Variables, Metrics, Logs and editable Settings.
- [x] **Compose**: create a `docker-compose` stack with an in-app YAML editor →
      Save & deploy
- [x] **Projects & environments**: create / rename / delete from the dashboard
- [x] Lifecycle for every kind: deploy / start / stop / redeploy / destroy
- [x] **Railway-style canvas** (React Flow) with draggable nodes, saved layout,
      inferred connection arrows, live updates and a minimap in Pro
- [x] **[Service Overview](../docs/dashboard-guide.md#service-connections)** with
      role-specific Open links and an interactive diagram of inputs and outputs
- [x] Live **Logs** + **Metrics** straight from the Docker API
- [x] **Dashboard auth** — per-user Dokploy login at `/login`; every route and
      Server Action is gated by `src/proxy.ts`, and log/metric streams only
      attach to Dokploy-managed containers
- [x] **Auto-URL** — deploying an app mints a public URL by default
      (`*.traefik.me` via Dokploy's generate-domain, or
      `<app>-<random>-<ip>.sslip.io`)
      on the Linux path
- [x] **Push-to-deploy & rollback** — per-app webhook URL + branch/auto-deploy
      controls in the Deploys tab; history rows with a registry snapshot can be
      rolled back
- [x] **Backups** — S3 destinations, scheduled backups (cron), back-up-now, and
      restore, per database
- [x] **Metrics history & alerts** — samples persist to the `switchyard-metrics`
      Postgres (survive tab close, range queries); crash-loops alert through
      Dokploy's notification channels
- [x] **Deployment logs** — build, container and HTTP logs of each deployment
