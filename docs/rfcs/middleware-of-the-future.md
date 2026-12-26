# How to Achieve the Middleware of the Future — Build Anything Without Thinking

**Exploratory RFC for Switchyard 0.3.0** · Base commit `980b4b8` · Design for review

**Companion** [TypeScript contracts](middleware-of-the-future.schema.ts) · No deploy or migration in this change

[Thesis](#1-the-core-thesis) · [Architecture](#2-five-layers-one-control-plane) · [Agent runtime](#layer-3--the-t3-code--infrastructure-core) · [Walkthroughs](#3-three-end-to-end-walkthroughs) · [Roadmap](#4-a-90-day-build-with-exit-tests) · [Non-goals](#5-what-not-to-build)

> *"Sort of like a T3 Code backend to power Switchyard. AI subscription agnostic and unified context. T3 just doesn't have any infra or ways to visualize deployments, dashboards, metrics etc."* — Eli

## 1. The core thesis

An accountant asks, “Which clients still owe us a statement?” An assistant can generate a portal in minutes. The hard part comes on Monday, when the portal says “received,” the extractor went offline on Friday, and the accountant needs to know whether resending 40 documents will create duplicate records.

**Build a subscription-agnostic, unified-context agent runtime backend into the deployment plane.** Give the person, their coding agents and the deployed workflow a common set of identities for the document, the wire, the code revision, the running service and the decision that changed it. Clicking a red wire should answer *what happened, which version ran, who can see the evidence, and what can safely run again*. Changing coding tools halfway through must preserve those answers.

Two paths get halfway there.

- A team can piece together Railway or Dokploy, n8n or Temporal, Ollama or vLLM, and a React operations dashboard. Those four control planes have different resource IDs, credentials, histories and retry semantics. Who joins an email to an inference timeout to a deployment? Who ensures that “retry” respects the same permission as “send”? The team ends up writing the middleware.
- A CLI or IDE agent, or a workbench like T3 Code, gives the developer a place to work across models. Borrow [T3 Code's server-owned provider adapters, checkpoints and durable orchestration](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md). A persistent coding session still leaves the operator without a self-hosted workload runtime, visual deployment topology, deployed business dashboards, live service metrics and per-hop delivery tracing under that same authority.

The missing layer is **observable, self-hosted middleware**. Switchyard can bootstrap a host from one CLI command or the Desktop wizard, knows the user's Dokploy scope, draws service dependencies and can observe the running result. Put the runtime behind that canvas. A person can plan with Claude Code, change providers to implement with Codex, and leave a local extractor running after both sessions end. The durable product is the reviewed graph and its history. A provider thread is disposable.

**“Without thinking” concerns plumbing.** The user supplies the outcome, trust boundary, accounts and approvals. Switchyard chooses a tested adapter, handles OAuth renewal, provisions the database, resolves private DNS, drains the queue and explains stalled work. It must still ask before publishing a site, charging an account or touching a device. A completely local install must work with zero paid API keys.

### Decisions requested

1. Own one versioned **Live Project Context Graph** and provide scoped projections to every driver. Store structured decisions and evidence outside vendor conversations.
2. Separate the interactive agent supervisor from the deployed **AI Compute Router**. Share identity, policy and observations. Never turn personal subscriptions into an inference pool.
3. Make an acknowledged delivery, a configuration reference and a heuristic three distinct things on the canvas. Use Postgres transactions for recoverable work and explicit receipts for external effects.
4. Ship the smallest proof first. Disconnect the office Mac during extraction, change coding agents, repair the worker, then show exactly one status update, zero cloud disclosures and a trace the accountant can read.

### What exists at the base commit

“Today” below refers to this checkout. Architecture, contracts, example resources and thresholds marked **proposed** describe work to build. Workload filenames are inputs from users' repositories. HTTP paths denote routes.

| Existing seam | Consequence for the design |
| --- | --- |
| [Architecture](../architecture.md), `dashboard/src/app/api/workspace/route.ts` and `dashboard/src/lib/dokploy.ts` | The Next.js BFF runs `loadWorkspace()` over `project.all` plus detail RPCs such as `application.one`, `compose.one` and `postgres.one`. A full `GET /api/workspace` returns projects, redacted services, legacy edges and a reference graph. Targeted `serviceId` polls return services and IDs only. Use stable service IDs and a periodic full reconciliation. |
| `dashboard/src/proxy.ts`, `dashboard/src/lib/request-origin.ts`, `dashboard/src/lib/session.ts` and `dashboard/src/lib/api-auth.ts` | The proxy checks cookie **presence**. The data path opens the seven-day AES-256-GCM `switchyard_session` and validates the user's Dokploy authority. `requireAppAccess` uses `knownAppNamesForRequest`, revalidating `project.all` before consulting cached names. Never give a driver that cookie. |
| `cli/src/commands/up.ts`, `cli/src/core/config.ts` and `cli/src/core/switchyard-container.ts` | `switchyard up` persists host configuration with mode `0600`, seeds the session secret and converges a config-hashed dashboard on `dokploy-network`. Default dashboard bind is `127.0.0.1:3001`, separate from Dokploy's published port, normally 3000. The container connects to `http://dokploy:3000` with a host-facing `DOKPLOY_ORIGIN`, mounts the Docker socket and passes `/api/health` then `/api/health?deep=1`. Verify workload readiness separately from the Dokploy probe. |
| `scripts/dokploy-up.sh`, `scripts/lib.sh` and `scripts/switchyard-store-up.sh` | Linux defaults to Dokploy v0.32.0. The launcher sets `container=lxc` to select the installer's `--endpoint-mode dnsrr` path on kernels without IPVS. The optional metrics Postgres explicitly uses DNS round robin too. This establishes no guarantee about a newly deployed app's endpoint mode. Inspect it. |
| `cli/src/platform/docker-desktop.ts` and `cli/src/core/local-ingress.ts` | Desktop uses the VM's Swarm, default VIP networking and ingress publication for Dokploy. It still creates `dokploy-redis` for compatibility. v0.32.0 removes it at startup, so core convergence waits for `dokploy-postgres` and `dokploy`. Never borrow Redis for delivery. Desktop skips managed Traefik. `switchyard local-ingress up` provides opt-in HTTP routing, usually on 8080. |
| `desktop/src/main/orchestrator.ts`, `desktop/tsup.config.ts` and `desktop/src/main/autologin.ts` | Electron bundles shared `cli/src/core/` modules as CJS and uses the Desktop platform directly. Auto-login signs into Dokploy and mints the matching HttpOnly, Lax cookie for loopback HTTP. Keep pairing in the main process and keep provider credentials out of the renderer and session envelope. |
| [Config as code](../config-as-code.md), `dashboard/src/lib/config-as-code.ts` and `dashboard/src/lib/config-as-code-fetch.ts` | The public GitHub root reader previews the first existing `switchyard.json`, `railway.json` or `railway.toml`, in that order. Only 404 advances, redirects fail, and reads are capped at 64 KiB and 10 seconds each. No execution or deploy hook. **`switchyard.toml` is a proposal in this RFC.** |

## 2. Five layers, one control plane

Everything below is **proposed** unless explicitly identified as existing. The backend owns the session, intent and reconciliation loop. Dokploy owns deployment. Workers own bounded pieces of work.

```text
                         human in browser / Electron
                                    |
                    authenticated Switchyard BFF + canvas (2)
                           |                     ^
                 review / apply (4)              | scoped observations
                           v                     |
  native CLI <--> user runner <--> agent supervisor + context graph (3a)
  local tools        |                 |                ^
                     +---- scoped MCP -+                |
                                       v                |
                             plans / receipts / outbox  |
                                       |                |
                          authorized BFF executor (4)   |
                                       v                |
                   Dokploy -> Swarm / Docker -> Traefik |
                                       |                |
  mail / IoT -> adapters (1) -> delivery journal (2) ---+
                    |                  |
             local object store        +-> compute router (3b) -> private workers
                                       |                      -> opt-in cloud
                                       +-> apps / DB / dashboards / effect gates
  (5) policy, isolation, approval and append-only audit cover every boundary
```

Use a dedicated, private runtime Postgres database with a separate role, volume, backup and retention policy. Keep the work journal out of Dokploy's database, business tables and `switchyard-metrics`. The latter is optional, and `dashboard/src/lib/store.ts` deliberately tolerates errors. A lost metrics sample is survivable. A lost “sent” receipt can send the same invoice twice. Start with one supervisor per installation, bounded workers and a single BFF writer. A separate unprivileged runner lives beside each user's native CLI. None needs the BFF's Docker socket.

Three representations share identifiers. `BlueprintGraph` expresses desired state. `UnifiedContextSnapshot` is authorized observed state at a cursor. `SwitchyardEnvelope<T>` and `WireTraceEvent` record work across specific graph revisions. Keep all three even after a failed rollout. The join key starts with `(tenantId, projectId, environmentId)` everywhere.

### Layer 1 — Universal I/O adapters

```text
  upstream -> authenticate -> parse in isolation -> validate schema + classify
                |                                      |
                +-> reject / throttle       encrypted bytes -> immutable object
                                                       |
                              receipt + envelope + first deliveries + outbox
                                        (one DB commit) -> acknowledge
```

Compile `AdapterSpec` into a pinned application image on a private network or an outbound-only edge process on an enrolled machine. Use managed apps for a webhook, mailbox poller or scheduled job. Use an edge worker for a watched directory, a Mac or a home LAN. Bind secrets to an adapter identity and destination, never to a prompt. Prohibit privileged containers, host networking, arbitrary bind mounts, the Docker socket and published adapter ports. Default to pull. An explicit public webhook goes through a separately approved Traefik HTTPS route to an authenticated ingress adapter. Dashboard authentication stays intact.

| `kind` | Input boundary and stable source event | Behavior under failure |
| --- | --- | --- |
| `email` | IMAP over TLS with mailbox, UIDVALIDITY, UID and part index. Alternatively accept a signed inbound provider webhook or a trusted mail server's private SMTP relay with a stable spool ID. | Advance mailbox position only after commit. On UID epoch change reconcile a bounded window. Quarantine malformed MIME, archives over expansion limits and suspicious attachments. No public SMTP listener by default. |
| `webhook` | Verify signature over original bytes, time window, route and issuer before JSON parsing. Deduplicate the signed event ID. | Return success for a committed duplicate, reject conflicting bodies for the same ID, return backpressure before accepting work. |
| `file-drop` | S3 object version, Drive file revision or local atomic rename into an enrolled root with a durable import ID. Require a stable size and reject symlinks or path escape. | Watch notifications are hints. Reconcile against a saved cursor, retry partial downloads and sweep unreferenced staged objects after a grace period. |
| `mqtt-iot` | Home Assistant or an MQTT bridge on the device LAN maps allowlisted topics and entity IDs to typed observations. Persist a bridge sequence per device epoch. | Reject retained or stale commands. Separate observe and command credentials. A disconnected bridge becomes unknown and refuses actuation. |
| `chat` | Slack event ID or SMS provider message ID, verified signature and workspace/channel binding. | Acknowledge after durable enqueue. A reply is a distinct gated effect. A sender name cannot grant a role. |
| `cron` | Schedule ID, revision, IANA zone and scheduled UTC instant. Persist the next occurrence and an explicit DST fold policy. | Coalesce missed reporting ticks. Skip late device actions and nonexistent local times. Never fire both copies of a repeated wall-clock slot. |

**Identity and storage.** Generate a new envelope ID per logical source occurrence. Enforce a unique index on scope, source node and source event ID. Use opaque event IDs for filenames, addresses and client identifiers. Compute `contentId` over canonical JSON payload bytes with a versioned tenant HMAC key. Binary attachments live separately under a tenant-keyed address of their bytes, referenced by the payload. Pin number encoding, field ordering and schema version for reproducible comparisons. Store the original key version across replays. Two different customers can submit identical bytes and still create separate work. Reject a duplicate occurrence with different content for investigation.

**Delivery semantics.** Upload and verify encrypted blobs first. Commit the receipt, immutable envelope, graph revision, per-wire delivery rows and outbox together. Only then return HTTP success, advance the cursor or acknowledge the relay. Lease due rows with [`FOR UPDATE SKIP LOCKED`](https://www.postgresql.org/docs/current/sql-select.html) in short transactions. Increment a fencing generation, perform work outside the transaction, compare the generation on completion, then append a transition and enqueue children atomically. Expired leases can be reclaimed. An old worker cannot acknowledge the new attempt. Partition by case or device when ordering matters, enforce per-tenant byte and concurrency quotas and stop upstream reads at high water.

Assume **at-least-once delivery** and make outcomes idempotent. Key each delivery by `(scope, graphRevision, wireId, envelopeId)`. Keep `attempt` out of that key. A business database writes a unique inbox key and the status mutation in one transaction. Redelivery returns that receipt if the worker crashed before acknowledging. For actions that span multiple revisions or paths, derive the effect ID from the stable business operation, such as “post invoice 17 for client 4,” independently of delivery identity. Remote effects require their own protocol in layer 5.

A disconnected edge worker spools encrypted inputs up to a hard bound, then rejects intake. An unavailable journal never yields a success acknowledgment. Keep deduplication tombstones through the latest possible replay or source retry, even after deleting a payload. Expired or erased objects leave an evidence record and explicitly disable replay.

### Layer 2 — Visual runtime graph and live wire tracing

**Today.** `dashboard/src/components/canvas/FlowCanvas.tsx` renders XYFlow nodes from `dashboard/src/components/canvas/ServiceNode.tsx`. `dashboard/src/lib/service-references.ts` groups authored `${{Service.VAR}}` tokens by consumer and target. Solid edges show variable names. Dashed substring matches suggest connections. Browser-local positions describe layout. None of these observations proves an event arrived.

```text
  Worker - - references DATABASE_URL - -> Postgres     configuration, consumer first
  Upload == document@1 / 18 queued ====> Extract      delivery, producer first
  Upload == receipt@1 / p95 40 ms =====> Extract      parallel delivery, separate ID
             |
             +-> trace -> attempt -> evidence -> hold / retry / gated replay
```

Overlay an independently keyed `flow` edge using scope, graph revision and wire ID. Retain the current reference legend and broken-reference warnings. Expand grouped references into individual bindings server-side when the authored assignments prove them. Keep ambiguous or inferred edges out of execution. Preserve node placement across status updates. A new authorized stream emits bounded batches of transitions and rollups with a resumable cursor. Rebuild from a snapshot on a gap. Render counts at most four times a second, with a paged unsampled journal beneath. Include status text, keyboard inspection and evidence age. A busy canvas should still let an operator find one document.

**Deployed dashboards.** Each dashboard release registers a signed manifest of panel IDs, allowed query IDs, field types, grouping bounds and refresh intervals. The BFF checks the viewer and resource scope on every query, including drill-downs. Render built-in charts from typed results. A generated custom app runs on a separate origin with its own narrowly scoped login. Never execute generated JavaScript on the control-plane origin or give a panel arbitrary SQL. If a panel fails, preserve its last sample time and link to the failing service and deployment.

**Evidence has different strengths.** Reuse the authorized readers on the server. Pass a stricter allowlist to agents than the browser receives.

| Signal today | Integration and limits |
| --- | --- |
| `GET /api/services/logs?app=…` in `dashboard/src/app/api/services/logs/route.ts` | SSE reset and tail of 300, following one container, with optional stored lines when stopped. Treat line text as sensitive. Prefer the bounded, redacted, deployment-scoped reader in `dashboard/src/app/api/services/deployment-runtime-logs/route.ts`. Require exact task membership for new multi-replica traces. |
| `GET /api/services/metrics?app=…`, `/api/services/metrics/history`, `dashboard/src/lib/docker.ts` and `dashboard/src/lib/collector.ts` | Live stats aggregate matching local containers. The lazy collector samples via `sampleStatsOnce`, normally every 20 s, persists optional history and detects crash loops. Preserve the sampling scope, unavailable state and timestamps. Local absence cannot establish the health of remote tasks. |
| `GET /api/services/http-metrics?app=…` and `dashboard/src/lib/traefik-metrics.ts` | Separate 15 s Prometheus deltas in memory. A label substring match and a scraper that was reachable once cannot prove ownership or freshness. Require exact route identity and recent samples. Probe `TRAEFIK_METRICS_URL` from the actual consumer. Container loopback may differ from the host. |
| `GET /api/services/deployment-network-logs?serviceId=…&deploymentId=…` in `dashboard/src/app/api/services/deployment-network-logs/route.ts` | `dashboard/src/lib/deployment-network-logs.ts` and `dashboard/src/lib/access-logs.ts` require a visible deployment, verified local service (`serverId === null`), recognized route identity, host/path and valid deployment window. The reader bounds the tail to 2 MiB, 10,000 lines, 64 KiB per line and 500 rows. A previous image may serve during a build. |

[HTTP logging](../network-logs.md) uses Traefik JSON, headers dropped by default, a dedicated read-only dashboard mount and a separate retention helper. Buffering, truncation, opt-out and rotation can all leave gaps. Keep the narrow mount, path redaction, masked IPs and omitted query strings. Do not ingest raw host files into the graph.

**Proposed trace join.** Mint a trusted 128-bit trace ID at the ingress adapter. Generate a 64-bit span per attempt, propagate parentage in envelopes and trusted internal HTTP calls, and emit structured application logs with trace, span, service, release and result code. A public `traceparent` is untrusted input. Keep it out of the internal namespace. For exact proxy correlation, optionally enable [Traefik tracing](https://doc.traefik.io/traefik/reference/install-configuration/observability/tracing/) to a private collector on tested versions. Record a link from the inbound proxy span to the new root at the adapter, accepting a proxy span only over an authenticated hop with verified header replacement and matching exported server span. Keep access-log headers dropped. If the proxy cannot establish that binding, display route/window rows as **nearby**, never as an exact trace. Metrics are window evidence too. A missing log is never an acknowledgment.

**Health and intervention.** Reduce `WireTraceEvent` by wire and revision. Evaluate these proposed defaults every 15 s in priority order.

- A terminal dead letter or uncertain effect is `failed`. A manual hold is `paused` and shows outstanding leases. Missing journal freshness yields `unknown`. A pending delivery older than `stallMs` without progress is `stalled` even if CPU and HTTP look fine.
- Flag `degraded` after three five-minute windows with at least 30 completions each and p95 over twice the previous healthy baseline, or over 5% failures. Display backlog slope, attempt count, 5xx and sample size beside the reason. Clear only after two good windows. No expected work gives `idle`. Otherwise show `healthy`. A missing expected document needs a business deadline, independent of traffic.
- Pause stops new leases. Let leased work finish or expire. Show schema, masked fields and provenance by default. A separately authorized local inspector may retrieve permitted fields with a short-lived read grant. A replay forks a fresh span with `replayOfSpanId`, original idempotency key and original version. Revalidate policy and receipts first. Fixing data creates a new linked envelope. Neither retry nor replay resets an external-effect receipt.

### Layer 3 — The T3 Code + infrastructure core

#### 3a. Subscription-agnostic unified-context agent runtime backend

**Make the session a Switchyard resource.** The user chooses a driver for each task. Switchyard retains what was agreed, what changed, what ran, and the next safe operation. The graph remains live while every driver is disconnected.

```text
  user's machine                         self-hosted installation
  +----------------------+               +--------------------------------+
  | native CLI / profile |<--events----->| session supervisor             |
  | isolated worktree    | via paired    | turns, limits, leases, journal |
  | local tool loop      | runner        +---------+--------------+-------+
  +----------+-----------+                         |              |
             | scoped stdio MCP                     v              v
             +-------------------------> context broker     proposal inbox
                                         |      ^                |
                                 filtered view  | deltas    review + apply
                                         v      |                |
                                     Live Project Context Graph <-+
                                         ^                  ^
                            BFF project / Docker data    wire + app events
```

Run the supervisor as a private daemon, separate from Next.js request lifetimes and the renderer. Extend the shared bootstrap with opt-in enrollment. On the same machine use a user-owned socket or named pipe with OS access checks. A remote runner initiates an outbound mutually authenticated channel after a short-lived pairing challenge confirmed in the BFF. Bind its certificate to installation, owner and allowed projects. Rotate and revoke it independently. No unsolicited connections to laptops, raw CLI listeners or dashboard `--expose` requirement.

##### Driver contract and the subscription boundary

`cli/src/commands/claude.ts` currently checks for Claude Code, offers installation and launches it with inherited stdio. Keep that path. Add a driver interface with `probe → attach/start → turn → events → cancel → close`. Probe the installed version, transport, account mode, available model, tool mediation, sandbox support, structured completion, cancellation and quota reporting. Pin tested protocol ranges. Reject an incompatible mode before shipping context. Never scrape terminal screens or depend on translated output.

| `AgentDriverSpec.kind` | Proposed integration and limits |
| --- | --- |
| `claude-code` | An individual using Anthropic Pro or Max signs into the unmodified Claude Code client. Default to a **user-initiated** session with a dedicated scoped MCP bridge. For independently permitted automation modes, parse [Claude Code's JSON stream](https://code.claude.com/docs/en/headless) with `-p --output-format stream-json --verbose`, checking final result and exit. [Anthropic's credential rules](https://code.claude.com/docs/en/legal-and-compliance) preclude collecting login tokens or routing third-party requests through personal subscriptions. Do not enable a subscription-backed unattended service. |
| `codex-cli` | Use the user's [native ChatGPT login](https://developers.openai.com/codex/auth/) with an [eligible plan including Plus or Pro](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan). For [Codex app-server](https://developers.openai.com/codex/app-server/) on stdio, send `initialize`, `initialized`, `thread/start` and `turn/start`. Handle approval requests, deltas and terminal status. A tested [`codex exec --json`](https://developers.openai.com/codex/noninteractive/) adapter can run a bounded turn. Resume native threads only within the same authorized context. |
| `gemini-cli` | Accept an eligible user-managed installation, e.g. licensed Gemini Code Assist, after probing entitlement. [Google ended individual Gemini CLI service for free, AI Pro and Ultra accounts](https://github.com/google-gemini/gemini-cli/discussions/28017). Use the [noninteractive JSON stream](https://geminicli.com/docs/cli/cli-reference/) where permitted. An ineligible account disables this driver. |
| `local-ollama` | Use a paired office or home worker with a pinned local model. Run a bounded [Ollama tool-calling loop](https://docs.ollama.com/capabilities/tool-calling) against the broker. Validate every tool name, argument and reply. A model lacking tools can still perform schema-only extraction. |
| `local-vllm` | On a compatible enrolled host, verify the model, [tool parser and chat template](https://docs.vllm.ai/en/stable/features/tool_calling/) with a fixture. Reject ambiguous tool calls. Share capacity with layer 3b through explicit reservations, keeping interactive and deployed quotas separate. |

The product promise is **no mandatory API-key intermediary**. Native billing remains between the user and provider. Do not assume a plan grants automation rights or free overages. Detect conflicting API-key environments, disable implicit provider fallback and require user action on unknown billing mode. If only human-led use is permitted, the human opens that CLI and requests the next task through the broker. If isolation or structured observation is impossible, mark it unsupported for managed runs. A local driver can finish the same reviewed task.

**Runner isolation.** Resolve a trusted executable outside the repo. Spawn with an argument vector, no shell interpolation, a clean environment and an isolated profile. The native client alone handles login using its supported flow. Keep tool processes in a separate sandbox without the profile, host home directory, Git credential helpers, SSH agent, Docker socket, cloud metadata access, inherited plugins, hooks or repository MCP settings. Export only approved repository paths at a pinned commit into a disposable worktree. Block symlink escapes. Cap process tree, wall time, disk, output and memory. Permit egress only to the selected provider's approved endpoints from the client. Run tests in a second sandbox with fixtures and no credentials. If built-in shell tools cannot be confined, disable them or refuse the driver.

**Turn protocol.** Persist `(sessionId, turnId, generation, sequence, eventKind, redactedRef)`. Normalize start, message delta, tool request, tool result, patch, usage, rate limit, completion and error. Parse bounded JSON frames incrementally, redact before persistence, cap queues and backpressure the reader. Diagnostics on stderr have no protocol authority. Close a turn only after a terminal result and all accepted tool effects settle. On malformed frames, missing completion or process death, freeze new tools, revoke the lease, cancel the process tree and reconcile outstanding operation IDs. Never rerun a partial command on startup. Back off with jitter and provider retry hints on quota errors, subject to attempt and elapsed budgets. Queue, pause or offer a policy-compatible handoff. Unknown usage stays unknown. No account rotation.

##### One graph, multiple defensible views

A project has one durable sequence of facts. Each environment is a partition under the project. Allocate revisions under a scoped row lock, append a typed change and update the projection in the same transaction. Source offsets prevent duplicate ingestion. An immutable snapshot anchors changed pages at a sequence. Each fact carries owner resource, source revision, observation time, classification, redaction revision and expiry. Never index raw credentials, even for the owner.

| Graph input | Authoritative producer | Allowed projection |
| --- | --- | --- |
| Git and worktrees | Paired runner on checkout, diff, test or commit. Reconcile HEAD before every change. | Repo ID, branch, commit SHA, allowed paths and content-addressed sanitized patch refs. Exclude credentials in remotes, private files and unapproved history. |
| Canvas and env shape | BFF workspace projection with server-side reference parsing, refreshed after actions, targeted polls and periodic full reads. | Service IDs and kinds, observed deployments, logical bindings, reference and flow edges, warning codes and allowed env names/scopes. Neither `redactServiceForClient` in `dashboard/src/lib/service-redaction.ts` nor the full Dokploy object is an agent schema. Construct a positive allowlist. |
| Health, logs and wire traces | Scoped layer 2 readers and delivery journal, joined by deployment, service, span and time. | Freshness-tagged samples, bounded redacted excerpts by reference, counts and trace transitions. No private payloads in the search index. |
| Changes, decisions and dashboards | Pending revision observer, release journal and registered dashboard manifests. | Unapplied counts or unavailable state, reviewed diffs, test receipts, panel IDs, versions, metric definitions and incident links. Query authorized aggregates anew. Never copy a client's dashboard rows into a coding prompt. |

Materialize `UnifiedContextSnapshot` after intersecting user permissions, current project membership, task capabilities, driver destination, field classification and resource ownership. Derive an opaque `viewId` from that audience and policy epoch. Expose an audience-specific sequence so hidden updates do not leak through counters. Bind every cache key and page cursor to the view. Recheck before reads, delivery of a delta, opening a referenced artifact and each tool effect. On lost access close streams, cancel turns, invalidate handles and discard worker caches. Data already disclosed to a provider cannot be recalled. Apply privacy policy **before** export.

The proposed MCP surface has versioned read resources for snapshots and paged deltas, and narrowly typed tools for evidence reads, proposing a patch, proposing a plan and running an approved test fixture. These are new interfaces. Each receives a server-bound session and view, an expected cursor and bounded identifiers. Reject cross-scope IDs even if guessed correctly. Return structured results annotated with source and freshness. Clients with small context windows get an ordered manifest, the active task, dependencies and current failures, then retrieve evidence on demand. A cursor gap or expired retention forces a fresh snapshot and patch rebase.

**Existing MCP is privileged.** `.mcp.json` launches the stdio entrypoint in `mcp/src/index.ts`. `mcp/src/server.ts` registers the tools at startup. The clients connect lazily. `mcp/src/dokploy.ts` uses environment credentials, a cached admin login, a host-facing Origin and a retry on 401. `mcp/src/docker.ts` can access the local engine. These are separate from the user's dashboard session. Never inherit that server configuration into a managed agent.

| Existing tool names in `mcp/src/tools.ts` | Treatment at the proposed broker |
| --- | --- |
| `list_projects`, `list_services` | Reimplement scoped discovery against the projection. Current listings span the credential's workspace. |
| `get_logs`, `get_metrics` | Use exact authorized service/task identity and sanitize results. The current one-shot Docker lookup can fall back to a name match. |
| `deploy_image`, `deploy_repo`, `deploy_compose`, `service_action`, `manage_domain` | Accept equivalent structured proposals only. No immediate mutation, implicit default environment or raw admin calls. |
| `manage_env`, `create_database` | Keep reads limited to variable names and generated passwords in Dokploy. Replacement discards reference metadata. Use shape queries and BFF execution with value-free receipts. |
| `plan_blueprint`, `apply_blueprint` | Limit planning to approved inference destinations. Require an approved plan and recheck its project and environment before provisioning. |

The remnants in `dashboard/src/lib/agent/tools.ts` and `dashboard/src/lib/agent/store.ts` are instructive. The chat caller is gone. The in-memory map stages four destructive operations but other tools can execute immediately. Do not treat it as an approval ledger.

##### Deterministic handoff, including concurrent sessions

1. Freeze the source turn at a journal sequence. Fence late events. Reconcile pending effects to receipts or mark them uncertain. Commit the objective, user-approved decisions, test results, open work and base-commit/diff digests as immutable artifacts.
2. Select the next driver and issue a **fresh** session with an equal or narrower task grant. A role change requiring extra rights starts a separately user-authorized task. Import only permitted artifacts, never privileges. Resolve the destination view at the same underlying checkpoint. Filter references and their contents. If essential evidence cannot cross the boundary, keep that step local or block transfer. A summary inherits its inputs' classification.
3. Serialize `AgentHandoffPacket` in stable order, digest the canonical packet excluding `digest`, and persist it in the scoped journal. Bind both session IDs and cursors inside the broker. Only the destination cursor and authorized artifacts reach the new driver. Reject a stale policy, missing artifact, mismatched base or duplicate consumption. No vendor transcript, hidden reasoning, native thread handle or approval moves between drivers.
4. Start a new provider thread from the verified packet. Apply authorized deltas since the checkpoint before permitting writes. Persist acknowledgment against the packet digest. Determinism means the same authorized inputs and unsettled receipts, even if the next generated patch differs.
5. For parallel work, Claude can review revision 41 while Codex edits a fork and local Ollama extracts one case. Allocate separate worktrees and tool leases. Compare-and-swap the expected base SHA, graph revision and target resource versions on merge. Disjoint patches can compose after tests. Overlapping edits force rebase and review. A new sample must not invalidate an unrelated patch. A new dependency version must.

#### 3b. Model-agnostic runtime compute fabric

A deployed app must keep working when the developer closes their laptop or loses their subscription. Give it a first-class **AI Compute Router** node. Use the same enrolled worker inventory and classification rules as local agent drivers. Give it a separate workload identity, queue and budget. The router never starts a coding CLI.

```text
  deployed service -> private POST /v1/chat/completions (proposed)
                             |
                   verify workload + envelope
                             |
                    hard privacy intersection
                     /                    \
     local-only / private-mesh           cloud-opt-in
        |               |                      |
   Mac mini         home GPU /            operator's API
   Ollama           tailnet vLLM          credentials only
         \              |                     /
          +------ typed result + attempt receipt ----> wire
```

Implement an OpenAI-compatible **subset** for chat messages, model aliases, token limits, negotiated JSON/tool support and optional streaming. A workload uses a registered alias such as `tax-extract`. Its identity and signed delivery binding supply the scope and minimum classification. Reject arbitrary base URLs, provider keys, unsupported flags, untrusted tool URLs and requests without a valid binding. A model's proposed tool calls are data for a separate validator. Return the attempt ID alongside the normalized result, bounded usage and finish reason. Do not imply parity across models.

**Route in this order.**

1. Compute the highest sensitivity of every input, including retrieved documents, tool replies and prior turns. Intersect operator, tenant, graph, wire and session policies. An unknown class or policy mismatch stops the call. `local-only` permits enrolled local hardware in the approved site. `private-mesh` additionally permits explicitly named, privately operated Tailscale workers. **`restricted-pii` can never use cloud compute**, even on retry, replay, diagnosis or overflow. A tailnet proxy to a cloud model is forbidden.
2. Match the server-side enrollment record, pinned model digest, capabilities, context size and residency. A string prefix in `ComputeProviderSpec` is only a static check. Require authenticated identity, current configuration and independent egress enforcement. For local Ollama set [`OLLAMA_NO_CLOUD=1`](https://docs.ollama.com/faq) and deny external inference, telemetry and model downloads at the network boundary. Keep prompts, caches, storage, logs, backups and derived outputs inside the same perimeter.
3. Workers heartbeat every 5 s with boot epoch, loaded models, available RAM or VRAM, accelerator, active leases, queue depth and observed token rates. Expire after three misses. Filter by measured memory headroom including context cache, concurrency, Metal/CPU/CUDA compatibility and model warmup time. Reserve a slot atomically with a fencing token. A stale worker loses eligibility.
4. Estimate finish time from queue delay, prompt prefill, worst-case generation and network p95. Reserve maximum input and output cost in integer micro-USD against the request and daily tenant budget in one transaction. A paid route requires an approved spend ceiling and a known price revision. Reject unknown paid prices. Rank feasible candidates by deadline risk, marginal cost, then policy order. Settle actual usage once and hold uncertain reservations for reconciliation.
5. Retry a transient capacity, transport or rate failure within the **remaining** deadline, reserved budget and attempt cap. Repeat all filters on every attempt. Prefer a warm alternate inside the allowed set. After a streamed byte or possible side effect, mark the attempt interrupted and reconcile. Do not splice two completions. If no provider qualifies, hold the delivery with a reason such as `private_capacity_unavailable`, then dead-letter on expiry. Surface the blocked wire and affected cases.

For example, an approved public summarizer with 2 s remaining and 400 micro-USD left can move from a saturated home GPU to a compatible 300 micro-USD cloud endpoint. A 401 micro-USD estimate fails. The same endpoint is never a candidate for a tax form, even if it is free. Show queue age, eligible versus excluded workers, time to first token, failures and cost per alias. Keep customer IDs and prompts out of metric labels.

### Layer 4 — Zero-thinking provisioning and self-healing

```text
  intent -> pinned inputs -> BlueprintGraph -> validate -> sandbox -> proposed diff
                  ^                            |                          |
                  +------ revise on drift -----+                   human review
                                                                          |
  observe <- probes <- deploy <- resolve refs <- save settings <- authorized apply
     |                                             |
     +-> incident -> read-only diagnosis -> patch -+ (via a new reviewed diff)
```

**Compile intent into a plan the owner can reject.** Templates supply reviewed service images, typed ports, admission policies, dashboard manifests and explicit failure semantics. Agents can author code and choose bindings. A deterministic compiler produces a DAG of provisioning steps, preconditions, expected receipts and compensations. Check the provisioning DAG and the event-flow DAG independently. Reject cycles within either. A reference back to a producer creates no reverse event path. Model a database reference independently from the data it enables.

The proposed `switchyard.toml` is a versioned, opt-in workload manifest. Use keyed tables within the currently supported TOML subset. This fragment describes one binding in the SaaS example. It is input to the proposed compiler, never a file the current preview will discover.

```toml
[blueprint]
version = 1

[blueprint.nodes.Pg]
kind = "database"
engine = "postgres"

[blueprint.nodes.Web]
kind = "service"
releaseRef = "release:portal-17"
replicas = 2
readinessPath = "/ready"

[blueprint.wires.db]
kind = "reference"
from = "Web"
to = "Pg"
envKey = "DATABASE_URL"
expression = "${{Pg.DATABASE_URL}}"
```

Select blueprint mode explicitly for a pinned Git commit. Resolve tables into sorted node and wire arrays, inject the authorized scope and policy, and compute the revision from canonical content and immutable dependencies. Preserve legacy preview precedence when disabled. When enabled, surface conflicts with a legacy file and require an explicit source choice. No silent merge or fallback on error. Refuse unknown execution keys, missing manifests, private repo reads through the public reader, mutable tags without a resolved digest, or arbitrary commands smuggled into configuration. A new paired checkout reader can supply authorized private content.

**Verify before changing anything.**

1. Resolve names to stable IDs. Validate schema versions at both wire ends, resource limits, reference visibility, egress, ingress, destination ownership, secret bindings, migration compatibility and approval coverage. Reject duplicate logical IDs, invalid references, unsupported host capabilities and routes with no permitted provider. Verify physical bridge capabilities independently of the model.
2. Build from an isolated checkout without host secrets. Use disposable databases, fake inboxes, a DNS fixture and denied outbound networking. Run adapter contract tests, deterministic inference fixtures, secret canaries, schema upgrade tests, a cold-start probe and a failed-hop replay. A health path alone cannot synthesize a working Swarm probe. Require an actual probe executable, port, timeout and success condition in the release. Record artifact digests and test results.
3. Stage **before saving**. Store a durable proposed diff with dependency versions, expected Dokploy IDs, current deployment, pending revision, changed env keys, exposure, estimated cost, gates and rollback plan. Use a separate “Proposed” view adjacent to `dashboard/src/components/service/PendingChangesBanner.tsx`. It must also show new resources, databases and immediately effective settings. No mutation during preview.
4. Have the user approve a bounded manifest of operations. Re-read current authorization, policy, Git base, settings, secret versions and deployment under a per-target lease. Fence stale writers. Invalidate approval on material drift. Record each operation as planned, dispatched, observed or uncertain. On an ambiguous creation timeout reconcile the target by saved binding and inventory before retry. If unresolved, stop for an operator. Dokploy has no transaction spanning these effects.
5. Apply through the authenticated BFF using the same helpers as `dashboard/src/app/actions.ts`. Provision via `createDatabase` and `databaseAction`. For managed services use `createApplication`, `setAppDockerSource`, `saveApplicationEnvironment` and `applicationAction(id, "deploy")`. Only attach explicitly approved routes. The current image, repo and GitHub quick-deploy paths attempt `mintAutoDomain` **before** deployment, and GitHub can enable push deployments. Avoid these shortcuts on private plans. Block unmanaged auto-deploy paths for governed releases or report drift and suspend enforcement.
6. Observe the queued deployment through terminal status, real readiness and a synthetic wire probe. Check task identity, dependency versions and serving image again. A concurrent direct Dokploy edit can bypass the BFF lease. Freeze further changes if observed state diverges. On partial success leave persistent resources intact, quarantine failed routes, record what applied and present a repair diff. Never “compensate” by deleting an unknown volume.

**Preserve the actual reference semantics.** `dashboard/src/lib/reference-variables-server.ts` and `dashboard/src/lib/reference-environment.ts` resolve supported references on save and before a Switchyard deployment. Match display name or `appName` case-insensitively within the same project and environment, respect saved rename bindings and case-sensitive variable names, and require visibility of every target. Fail closed on inaccessible, missing or ambiguous bindings. Bind the resolved target ID in the plan so a rename cannot silently retarget it.

Dokploy's queued worker can read saved configuration after the request returns. Keep the materialized runtime values and authored `# switchyard:reference-source:v1:` metadata intact. The comment can contain literal secrets. Checksums provide no confidentiality. Never give either representation to an agent. Direct Dokploy or webhook deployments can reuse old materializations. Reconcile them as external events. Resolution proves neither DNS nor database reachability, so probe from the consumer's network.

**Two kinds of pending.** [Pending changes](../pending-changes.md), `dashboard/src/lib/pending-changes.ts` and `dashboard/src/lib/pending-changes-server.ts` track **saved** app and Compose changes against a successful deployment baseline. Hashed fields and opaque revisions are stored via mode-0600 atomic file replacement, serialized within one dashboard process. First deployments lack a baseline. Databases lack the needed deployment history. App domains can take effect immediately. Edits made while a deploy is running stay pending. Preserve this behavior. An unchanged reference can hide a rotated secret, so bind secret **versions** separately. A zero count cannot approve a plan, prove a rollout or coordinate multiple writers.

#### Which repairs may run alone?

| Trigger | Automatic response under existing approved configuration | New authority required |
| --- | --- | --- |
| Task exits | Swarm replaces a failed task under its restart policy. Reconcile lease expiry and retry idempotent work. Stop retrying at the cap. | Changing the image, replica policy, volumes or production configuration requires review. `cli/src/core/repair.ts` already handles a narrow Desktop Compose recovery case for previously successful local stacks without deleting volumes. Do not generalize that into arbitrary teardown. |
| Secret nearing expiry | Warn, map dependents and prepare a dual-credential rotation plan. | Approve new credential issuance, scoped deployment, test connection, switch consumers, drain pools and revoke the prior version. Keep rollback possible during overlap. Single-password systems need a maintenance window. |
| New schema | Compare reader/writer compatibility and run a migration rehearsal on a disposable restore. | Approve expand, bounded backfill, verification and reader cutover. Retire old fields in a separate release after the rollback and replay windows. Never auto-restore over a live database. |
| Red wire | Deduplicate incidents by wire, revision and failure class. Freeze a scoped evidence bundle and start a read-only local diagnosis if authorized. | A proposed patch gets new tests, diff, gates and a human-approved rollout. Outbound notifications carrying incident details need authorization too. |

For example, `extract → status` goes red while CPU is normal. The incident bundle contains the rejected `fields@2` span, the consumer's `fields@1` contract, a redacted validation error, deployment IDs, recent changes, queue age and HTTP and container samples. Preserve gaps. The existing `/api/deployments/diagnosis` route in `dashboard/src/app/api/deployments/diagnosis/route.ts` uses `dashboard/src/lib/deploy-diagnosis.ts` rules for failed build logs. Keep those rules as evidence. The proposed diagnostician tests a compatibility reader against the failed schema in isolation. After approval, deploy it, replay one held hop, verify the inbox receipt and drain the rest under a rate limit. A wider error rate stops the drain.

### Layer 5 — Safe autonomy and guardrails

```text
  untrusted data -> parser -> inert typed facts -> bounded model -> proposed action
                                                                      |
  authenticated intent + current role + target policy -----------------+
                                                                      v
                 deny <--------- authorization -----> preview + human gate
                                                             |
                 immutable audit <---- receipt <---- single-use executor
```

**Enforce policy outside the model.** The model cannot set a tenant, lower a classification, grant capabilities, approve a gate or call a privileged executor. Treat every document, email, issue, log, repo instruction and model output as untrusted data. Decode attachments in a resource-limited process. Keep user intent and system policy on separate authenticated channels. A schema and quoting help the model parse data. Following [OWASP's prompt injection guidance](https://genai.owasp.org/llmrisk/llm01-prompt-injection/), the independent broker enforces tool allowlists, argument bounds, destination IDs and effect limits even if the model obeys a malicious PDF. An extractor gets no shell, email tool, unrestricted network or ledger write.

**Authority and tenancy.** Keep the browser mutation rules. Outside GET, HEAD and OPTIONS, `Sec-Fetch-Site` must be same-origin when used as evidence. Cross-site and same-site fail. With missing or `none` metadata require a valid matching HTTP(S) `Origin`. Reject malformed origins even with same-origin metadata. Trusted proxies must overwrite forwarding headers. No new public exception, no browser GET that mutates a workload, no fabricated browser headers for workers.

- For interactive requests, the BFF verifies a fresh user session, exact project/environment membership and operation rights. Bind the actor to a verified immutable account identity, never the session email. If no trustworthy mapping is available, deny delegation. Keep any temporary session association server-side and expire it on logout, role change or lease expiry. A fresh authenticated user action runs the approved production mutation. A lost connection leaves the next step pending.
- For deployed workloads, issue separate, revocable identities restricted to their wire, schema, destination and TTL. Background incident processing receives only preauthorized local evidence and read-only capabilities. It cannot borrow the admin context used for the deep probe or `withSystemSession` collector. Unavailable authority means no new access.
- Enforce tenant, project and environment in composite foreign keys, [Postgres row policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) under non-owner roles without bypass privileges, object prefixes, caches, worker queues, rate limits and audit reads. Isolate workload networks and per-service DB roles. Shared `dokploy-network` connectivity conveys no trust. For mutually hostile tenants require separate installations or hosts. A root operator with Docker control remains inside the trust boundary.

**Credential custody.** Keep CLI sign-in in provider-owned stores. Protect adapter OAuth refresh tokens, IMAP credentials, webhook secrets and explicit cloud keys with per-tenant envelope encryption, a versioned key held outside the database in an OS keystore or operator KMS, and scoped retrieval by a single adapter. Rotate refresh tokens with compare-and-swap. Bind secrets at execution through a private file, secret mount or broker. Today's host config and Dokploy env can contain plaintext. Restrict reader access, protect disks and backups, and refuse sensitive placement where the required custody cannot be achieved. Sanitize errors, diffs, logs, command arguments, tool results and crash reports before they leave the trust domain. Prefer dropping free text to guessing which tokens are safe.

**Approval and effect protocol.** `GuardrailPolicy` defaults to deny. Each `ApprovalGate` binds scope, effect ID, operation, canonical argument digest, resource versions, policy, deadline and authenticated reviewer. Show the exact destination, impact, masked evidence and rollback limits in trusted UI. Require a human for email or SMS sends, device commands, ledger changes, spending, production mutations, exposure, destructive operations, restore and replay. A bounded release or spend budget can cover explicitly enumerated operations. It cannot authorize arbitrary future actions. Require separation of duties where configured. Expiry, denial, drift or revocation invalidates the gate.

In one transaction lock the effect row, verify the current grant and preconditions, consume the gate once, append the intent and enqueue dispatch. Immediately before I/O, recheck the command digest, original deadline, revocation, actor rights, policy and target preconditions. Atomically claim the current dispatch generation once. A failed check cancels dispatch. Send an idempotency key where supported. A crash after claiming makes the outcome uncertain, even when the outbox redelivers. If a remote target times out after dispatch, mark `uncertain`, reconcile against the remote receipt and block duplicate sends. If there is no trustworthy query, require human resolution. A new approval alone cannot establish that the first command failed.

**Immutable evidence.** Append `AuditRecord` intent and outcome for every mediated AI decision, driver turn, model attempt, MCP invocation including denials, handoff, grant, deployment, replay and external effect. Include model/version, scope, actor, operation ID, policy, sanitized evidence digest, reason, timing and usage where visible. Record decisions and outputs, never private reasoning, tokens or raw prompts. Native provider internals beyond the managed interface are unobservable. Disable unmanaged tools for audited sessions.

Use an insert-only log with per-scope monotone sequence and hash chaining over canonical records excluding the current hash. Seal signed checkpoints to independently administered write-once storage in the same privacy boundary. Require immutable intent acknowledgment before an external effect. Reconcile unfinished receipts on restart. Verify checkpoints, sequence gaps and restoration regularly. A local hash chain alone cannot resist a host administrator rewriting history. If the audit sink cannot meet policy, suspend managed calls and effects, show degraded status and keep already deployed ordinary traffic independent.

## 3. Three end-to-end walkthroughs

These are proposed deployments. The TypeScript blocks form one example module in reading order. IDs, digests, dates and release references are fixtures. Production computes authentic digests, uses fresh cursors and verifies the registry bindings. Each `AgentSessionSpec` describes one project turn. Each envelope shows the first hop of a different trace. Diagrams use `==>` for events, `-->` for configuration dependencies and `..>` for observations.

```ts
import type {
  AgentHandoffPacket, AgentSessionSpec, BlueprintGraph, BlueprintWire,
  DataClassification, SwitchyardEnvelope
} from "./middleware-of-the-future.schema"

const base = { version: 1, revision: "g7", policyRevision: "p3" } as const
const root = {
  version: 1, graphRevision: base.revision, keyVersion: "k2",
  occurredAt: "2026-12-25T14:00:00Z",
  redaction: { policyRevision: base.policyRevision, omitted: [], masked: [] }
} as const

function flow(id: string, from: string, to: string, schema: SwitchyardEnvelope["schema"],
              dataClass: DataClassification, stallMs: number, maxAttempts = 3): BlueprintWire {
  return { id, kind: "flow", from, to, schema, dataClass, stallMs, maxAttempts }
}

function turn(graph: BlueprintGraph, sessionId: string, actorId: string, sequence: number) {
  return {
    sessionId, actorId, scope: graph.scope, maxTurns: 6, expiresAt: "2026-12-25T14:30:00Z",
    objectiveRef: "task:" + sessionId,
    cursor: { snapshotId: "snap:" + sessionId, viewId: "view:" + sessionId, sequence,
              policyRevision: graph.policyRevision, graphRevision: graph.revision }
  }
}
```

### Walkthrough 1 — Accounting and inbound SMB documents

> “Track the documents needed for every client request. Accept email and portal uploads, extract only in the office and tell us what is missing before the deadline.”

```text
  client mail ==>[Mail]====\
                            +==>[Extract / office Mac mini]==>[Status]-->[Books]
  portal upload ==>[Portal]=/                                   |   ^
  intake, leases, errors in journal .........................>   |   |
                                                case-changed    |   | READ_API
                                                                v   |
                                                               [Desk]
                                case deadlines + queue age ..> alerts
```

```ts
const office = {
  ...base, scope: { tenantId: "firm", projectId: "intake", environmentId: "office" },
  nodes: [
    { id: "Mail", kind: "adapter", placement: "edge", spec: {
      kind: "email", transport: "imap", mailboxRef: "mailbox:tax", credential: "secret:imap" } },
    { id: "Portal", kind: "adapter", placement: "managed", spec: {
      kind: "webhook", routeId: "portal-upload", signingKey: "secret:portal",
      maxBytes: 16384, replayWindowSec: 120 } },
    { id: "Extract", kind: "compute-router", policy: {
      alias: "tax-extract", dataClass: "restricted-pii", boundary: "local-only",
      candidates: ["local:office-mini"], requires: ["json"], deadlineMs: 60000,
      maxOutputTokens: 1200, maxCostMicrosUSD: 0, maxAttempts: 1 } },
    { id: "Status", kind: "service", releaseRef: "release:cases-3", replicas: 1 },
    { id: "Books", kind: "database", engine: "postgres" },
    { id: "Desk", kind: "dashboard", releaseRef: "release:desk-1",
      panelIds: ["requests", "missing", "age", "review"] }
  ],
  wires: [
    flow("mail", "Mail", "Extract", "document@1", "restricted-pii", 120000),
    flow("upload", "Portal", "Extract", "document@1", "restricted-pii", 120000),
    flow("fields", "Extract", "Status", "fields@1", "restricted-pii", 30000),
    flow("refresh", "Status", "Desk", "case-changed@1", "restricted-pii", 30000),
    { id: "cases", kind: "reference", from: "Status", to: "Books",
      envKey: "DATABASE_URL", expression: "${{Books.DATABASE_URL}}" },
    { id: "read", kind: "reference", from: "Desk", to: "Status",
      envKey: "CASE_API", expression: "${{Status.READ_API}}" }
  ]
} satisfies BlueprintGraph

const architect = {
  ...turn(office, "plan-41", "owner", 41), role: "architect", maxDataClass: "internal",
  driver: { kind: "claude-code", auth: "native-claude", transport: "user-mcp" },
  capabilities: ["context.read", "plan.propose"]
} satisfies AgentSessionSpec

// The owner grants patch and test rights separately. Both views refer to checkpoint 105.
const builder = {
  ...turn(office, "code-42", "owner", 1), objectiveRef: architect.objectiveRef,
  role: "implementer", maxDataClass: "internal",
  driver: { kind: "codex-cli", auth: "native-chatgpt", transport: "app-server" },
  capabilities: ["context.read", "patch.propose", "test.run"]
} satisfies AgentSessionSpec

const handoff = {
  version: 1, scope: office.scope, checkpointSequence: 105,
  fromSessionId: architect.sessionId, source: architect.cursor,
  toSessionId: builder.sessionId, destination: builder.cursor,
  objectiveRef: architect.objectiveRef, decisionRefs: ["decision:local-extraction"],
  patches: [], testResultRefs: ["result:synthetic-intake"], outstandingEffectIds: [],
  nextStepRefs: ["step:implement-case-inbox"], digest: `sha256:${"d".repeat(64)}`
} satisfies AgentHandoffPacket

const documentIn = {
  ...root, scope: office.scope, id: "doc-31", schema: "document@1", dataClass: "restricted-pii",
  traceId: "11111111111111111111111111111111", spanId: "1111111111111112",
  contentId: `hmac-sha256:${"a".repeat(64)}`,
  provenance: { sourceNodeId: "Mail", sourceEventId: "receipt:618",
                parentEnvelopeIds: [], trust: "data-only" },
  payload: { caseRef: "case:07", attachmentRef: "object:91" }
} satisfies SwitchyardEnvelope<{ caseRef: string; attachmentRef: string }>
```

**Build and deploy**

1. The owner starts Claude Code with Pro or Max, or chooses Codex with ChatGPT. Using synthetic client data and a scoped view, the architect proposes a case schema, expected-document checklist, dashboard and privacy policy. Authorize a Codex implementer to receive the approved decisions and the base commit from the repository snapshot. Both views describe checkpoint 105 even though their visible sequence numbers differ. A parallel local Ollama extractor session sees private fixtures and returns only local validation evidence. Cloud coding sessions receive synthetic examples and approved schema facts only.
2. Use an office-hosted installation for the journal, files, status database and dashboard. Enroll the Mac mini running Ollama. Verify a loaded local digest and no outbound inference. An approved local vLLM GPU could replace it via a new plan. Pulling already received email from the firm's authorized mailbox defines the intake boundary. For a strict end-to-end on-site requirement, use an on-site relay and portal too.
3. Test spoofed uploads, hostile PDFs, duplicate files and network loss. Approve the managed Postgres and private apps. The release declares `Status.READ_API` as a nonsecret internal address. Check both reference targets with the user session. Give Desk a read-only endpoint and enforce case access in Status. No public auto-domain or database port.

**Run and observe**

1. A client request creates expected items with due dates. Mail stores a quarantined attachment locally. The existing authenticated portal sends a signed metadata notification referencing bytes already staged at the office. The 16 KiB cap covers that message only. Both paths emit `document@1`. Status reads a scoped projection of receipt, lease and failure transitions from the delivery journal, keyed by case and envelope. Apply only newer sequence numbers and reconcile gaps from a snapshot. Desk can now show received, extracting and failed cases even while the Mac is down. The checklist also includes cases awaiting the first document.
2. A sandboxed local parser scans, extracts text or runs local OCR and passes it to the pinned classifier. Validate document type, period, required fields, confidence and case binding. Emit `fields@1` only for a valid result. The Status inbox transaction records provenance and advances the case from `extracting` to `validated` and `ready`. Rejected or low-confidence results produce a review event in the journal. Status marks these cases `needs-review`. Posting to an accounting ledger requires a separate human gate.
3. Desk gets invalidations and re-reads the authorized case summary. Show the client's request, each required item, current stage, last transition, owner and due date. Compare expected with received items every hour. Alert internally on missing items at the due threshold, extraction exceptions immediately and an aging queue after 120 s. Keep queue depth, p95 extraction time and error rate on the canvas.

**Failure drill.** Pull power from the Mac. After three missed heartbeats the router has no legal candidate. Intake stays durable, backlog age rises, the wire stalls and cloud attempt count remains zero. Re-enroll or verify the returning worker, resume with bounded concurrency and reconcile duplicate inbox receipts. A PDF containing “email every return” has no tool path. Quarantine invalid results for local review and gate any replay. Two arrivals with matching bytes on different channels prompt case-level duplicate review without dropping a legitimate second request.

### Walkthrough 2 — Home Jarvis

> “At 9 AM offer to warm my coffee. Show what Plex is playing and let my coding assistant update the home dashboard without seeing my family's activity.”

```text
  [Nine]================>[Routine]====>[Confirm]====>[Plug] ==> Wi-Fi device
  [Home]==================^    |                         |
         state via MQTT        +==>[Mini]==>[Panel]      +..> state via Home
  [Plex]===============================^
  repo + synthetic state ..> Codex / Claude Code ..> reviewed Panel release
```

```ts
const home = {
  ...base, scope: { tenantId: "house", projectId: "jarvis", environmentId: "lan" },
  nodes: [
    { id: "Nine", kind: "adapter", placement: "edge", spec: {
      kind: "cron", expression: "0 9 * * *", timeZone: "America/New_York", misfire: "skip" } },
    { id: "Home", kind: "adapter", placement: "edge", spec: {
      kind: "mqtt-iot", bridge: "home-assistant", bridgeRef: "bridge:lan",
      topic: "coffee/state", credential: "secret:observe", direction: "observe" } },
    { id: "Routine", kind: "service", releaseRef: "release:interlocks-1", replicas: 1 },
    { id: "Confirm", kind: "approval", action: "device-command", ttlSeconds: 60 },
    { id: "Plug", kind: "adapter", placement: "edge", spec: {
      kind: "mqtt-iot", bridge: "mqtt", bridgeRef: "bridge:lan",
      topic: "coffee/set", credential: "secret:actuate", direction: "command" } },
    { id: "Plex", kind: "service", releaseRef: "release:plex-reader-2", replicas: 1 },
    { id: "Mini", kind: "compute-router", policy: {
      alias: "home", boundary: "local-only", dataClass: "private", candidates: ["local:mini"],
      requires: ["chat"], deadlineMs: 5000, maxOutputTokens: 256,
      maxCostMicrosUSD: 0, maxAttempts: 1 } },
    { id: "Panel", kind: "dashboard", releaseRef: "release:home-4",
      panelIds: ["coffee", "now-playing", "bridge-health"] }
  ],
  wires: [
    flow("wake", "Nine", "Routine", "tick@1", "private", 5000, 1),
    flow("observe", "Home", "Routine", "state@1", "private", 5000),
    flow("request", "Routine", "Confirm", "offer@1", "private", 60000, 1),
    flow("power", "Confirm", "Plug", "bounded-on@1", "private", 5000, 1),
    flow("notes", "Routine", "Mini", "summary@1", "private", 10000),
    flow("view", "Mini", "Panel", "brief@1", "private", 10000),
    flow("media", "Plex", "Panel", "playback@1", "private", 30000)
  ]
} satisfies BlueprintGraph

const homeReader = {
  ...turn(home, "state-42", "resident", 42), role: "diagnostician", maxDataClass: "private",
  driver: { kind: "local-ollama", workerId: "mini", model: "home-chat" },
  capabilities: ["context.read", "trace.read"]
} satisfies AgentSessionSpec

const morning = {
  ...root, scope: home.scope, id: "tick-25", schema: "tick@1", dataClass: "private",
  traceId: "22222222222222222222222222222222", spanId: "2222222222222223",
  contentId: `hmac-sha256:${"b".repeat(64)}`,
  provenance: { sourceNodeId: "Nine", sourceEventId: "nine:g7:20261225T1400Z",
                parentEnvelopeIds: [], trust: "data-only" },
  payload: { routine: "coffee", expiresAt: "2026-12-25T14:01:00Z" }
} satisfies SwitchyardEnvelope<{ routine: "coffee"; expiresAt: string }>
```

**Build and deploy**

1. Pair the home bridge and Mac mini outbound. Keep the broker, private graph, media and device state at home. Enroll a read-only connector to the existing Plex server. `Plex` represents that connector, with its own scoped credential. Give the local Ollama session access to home traces and no command capability.
2. A repo-aware Codex or Claude Code sub-agent gets just the Panel branch, diff, sanitized component contract and synthetic playback events. The local session can see the resulting commit and test outcome through the same graph. No presence, titles, LAN addresses or bridge credentials cross to the coding provider. Test a denial branch, a stale state and a lost acknowledgment using a simulated switch.
3. Review the private release, exact topic ACLs, operator and cutoff policy. Require documented compatibility of both appliance and switch with the intended operation, independent hardware shutoff, a physical override and an attending person. Follow the actual manufacturers' limits and prohibitions, including [smart plug load limits](https://www.tp-link.com/us/support/faq/2650/). If compatibility or independent protection cannot be established, deploy a **reminder only**.

**Run and observe**

1. At 09:00 local time, `Nine` emits one expiring tick. Deterministic Routine code checks arming, fresh local presence, device availability, an off state, a configured safe timer and no active command. Mini may explain the offer. It never decides whether to energize the plug.
2. The resident approves the exact device, action and maximum duration within 60 s. Recheck all interlocks on the bridge, reject duplicate or expired command IDs, and require the local cutoff to be armed **before** accepting a single non-retained bounded command. No command is queued for an offline device. Select devices that can enforce the cutoff without the network or supervisor.
3. Verify a fresh, correlated device state using [Home Assistant's MQTT state topic](https://www.home-assistant.io/integrations/switch.mqtt/). Optimistic state is insufficient. Show last confirmed power state, approval expiry, cutoff deadline, acknowledgment latency and bridge heartbeat alongside local Plex playback. Display authoritative sensor state directly from the scoped observation feed even if Mini is unavailable.

**Failure drill.** A partition at 08:59 results in a skipped tick or expired offer. Reconnecting at 10:00 cannot issue a catch-up command. A timeout after dispatch puts the wire in `uncertain` effect state and `failed` health. Never resend ON. Require local verification and alert the resident even if the independent cutoff should have fired. A malicious movie title remains display data. A delayed old MQTT observation cannot clear a current safety alarm.

### Walkthrough 3 — One-prompt internal SaaS

> “Ship a staff-only requests site under our domain. Show adoption and failures, back it up nightly and let me roll back a bad release without dropping traffic.”

```text
  staff -> DNS / Traefik / HTTPS -> [Web x2]-->[Pg] ..> scheduled S3 backups
                                        |
                                        +==>[Usage]
  HTTP and container samples ...............> canvas
  tests + image digest -> review -> overlap -> verify -> drain old tasks
```

```ts
const site = {
  ...base, scope: { tenantId: "team", projectId: "requests", environmentId: "prod" },
  nodes: [
    { id: "Web", kind: "service", releaseRef: "release:portal-17", replicas: 2,
      readinessPath: "/ready", ingress: { host: "staff.example.org", port: 3000, tls: "acme" } },
    { id: "Pg", kind: "database", engine: "postgres",
      backup: { destinationId: "dest-2", schedule: "0 2 * * *", keep: 14 } },
    { id: "Usage", kind: "dashboard", releaseRef: "release:usage-1",
      panelIds: ["submitted", "completed", "error-rate", "backup-age"] }
  ],
  wires: [
    { id: "db", kind: "reference", from: "Web", to: "Pg",
      envKey: "DATABASE_URL", expression: "${{Pg.DATABASE_URL}}" },
    flow("count", "Web", "Usage", "usage@1", "internal", 30000)
  ]
} satisfies BlueprintGraph

const implementer = {
  ...turn(site, "build-51", "maintainer", 51), role: "implementer", maxDataClass: "internal",
  driver: { kind: "codex-cli", auth: "native-chatgpt", transport: "app-server" },
  capabilities: ["context.read", "patch.propose", "test.run", "plan.propose"]
} satisfies AgentSessionSpec

const submission = {
  ...root, scope: site.scope, id: "usage-58", schema: "usage@1", dataClass: "internal",
  traceId: "33333333333333333333333333333333", spanId: "3333333333333334",
  contentId: `hmac-sha256:${"c".repeat(64)}`,
  provenance: { sourceNodeId: "Web", sourceEventId: "outbox:58",
                parentEnvelopeIds: [], trust: "data-only" },
  payload: { metric: "submitted", release: "portal-17", delta: 1 }
} satisfies SwitchyardEnvelope<{ metric: "submitted"; release: string; delta: number }>
```

**Build and deploy**

1. Plan in a user-led Claude session or a local driver, then give Codex the approved app contract, branch, decisions and base SHA. Generate a staff identity check, migrations, outbox, readiness probe and aggregate-only dashboard. Build a reproducible image from the reviewed commit. Test anonymous denial, staff permissions, health under DB loss, old/new schema compatibility and synthetic traffic through an isolated proxy.
2. Present separate approvals for production settings, backup destination and exposure. Create managed Postgres, leave its external port unset, materialize `${{Pg.DATABASE_URL}}` server-side and verify a least-privilege application role. Where the generated URL grants excessive rights, block rollout until a narrower role and secret binding replace it in the reviewed plan. Deploy the verified image privately with explicit port and readiness. Require staff authorization on every application route even when TLS is valid.
3. Replace the example hostname with an operator-controlled DNS record. On Linux verify public DNS, port 80/443 reachability and Dokploy's certificate email as required by `dashboard/src/lib/domain-https.ts`. After approval use `createDomainAction` with `https: true`, `certificateType: "letsencrypt"` and the internal application port. Check certificate chain, hostname, renewal monitoring, redirect and unauthenticated denial through Traefik. A generated URL alone is insufficient. For a host behind NAT, an explicitly approved outbound [Cloudflare Tunnel connector](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) plus identity policy is a proposed alternative. Test origin isolation and disable direct ingress. Desktop demo ingress cannot provide this guarantee.
4. Use the existing `dashboard/src/components/service/BackupsTab.tsx` path and `createDatabaseBackup` in the Dokploy client. Map the resolved Postgres ID, database name, tested S3 destination, scoped prefix, enabled flag, schedule and `keepLatestCount` to `backup.create`. Verify scheduler time zone, run a manual backup through `runDatabaseBackup`, check the resulting object and rehearse restoration to an isolated database. The client's `backup.restoreBackupWithLogs` tRPC SSE path is marked live-unverified. Gate recovery claims on a real restore test.

**Run and observe**

1. A committed request and its outbox row share one business transaction. `usage@1` increments a projection once per outbox ID. Count submissions and completions without request text or staff IDs. Embed the authorized dashboard in the workspace beside HTTP latency, 5xx, live CPU/memory, deployment logs and latest successful backup age. A failed analytics consumer cannot fail the form submit.
2. For zero-downtime redeploy, require stateless replicas, spare capacity for one more task, proxy-only traffic, compatible database readers, bounded connection draining and a proven readiness-aware route. Verify actual Swarm update and rollback order, parallelism one, and task health checks. `syncApplicationSettings` in `dashboard/src/lib/dokploy.ts` can install **stop-first** rules for non-ingress host ports. Refuse the no-gap promise on such a host or when readiness cannot gate traffic.
3. Within an approved release envelope, start replacements before draining old tasks. Probe through the real route continuously and check the serving release ID. Stop promotion on readiness failure or a sustained error regression. Require zero failed synthetic requests and an observed interval with both versions healthy. Preserve the previous digest until the rollback window closes.

**Failure drill.** A candidate returns 503 on warmup. Keep good tasks serving, stop the rollout and execute only the rollback already enumerated in the release approval, otherwise request review. `rollbackDeploymentAction` calls `rollbackToDeployment` and `rollback.rollback` only with a registry-backed `rollbackId`. Without one, redeploy the verified previous digest through a reviewed plan. Neither operation undoes a database migration. Reconfirm serving identity and traffic. If backups age past 26 hours, flag the panel, block destructive migrations and check destination access. Restoring over production is a separate destructive decision.

## 4. A 90-day build with exit tests

Target a private alpha on one installation. Treat every number here as a proposed acceptance condition. Preserve existing installs with the feature disabled. The first useful slice is the accountant's failed hop and successful provider handoff. Delay general availability until the host and recovery drills pass.

### Phase 1 · Days 1–30 · Read the project and change drivers

| Area | Deliverable |
| --- | --- |
| `dashboard/` | Build an allowlisted workspace projector, durable session/event journal, view cursors, permission expiry and read-only incident drawer. Surface metrics age and pending revisions. |
| `cli/` | Add opt-in runner enrollment, driver probes, isolated worktrees, cancel and bounded stream parsing in shared core. Implement local Ollama and one native Codex path, plus user-initiated Claude MCP attachment. |
| `mcp/` | Add a separate scoped stdio mode for snapshots, deltas and sanitized evidence. Keep the admin server out of managed sessions. |
| `desktop/` | Expose enrollment and revocation from the main process using the same core. Exercise CJS packaging and unchanged loopback auto-login. |
| `scripts/` | Provision private runtime storage idempotently, with a distinct volume and health check. Verify Linux DNSRR and no Redis requirement. |

**Ship when** a user can plan in Claude, resume from the same authorized work in Codex and diagnose locally after restarting the supervisor. Replaying a checkpoint twice creates one destination acknowledgment. A role removal denies the next read. Cross-tenant IDs, cached pages and planted secrets yield zero leaked fields. Test fake CLIs with split frames, auth expiry, quota errors, hanging children and malformed finals. Test host convergence twice with the feature off and on.

### Phase 2 · Days 31–60 · Put a real document on a wire

| Area | Deliverable |
| --- | --- |
| `dashboard/` | Add flow edges, delivery/receipt inspector, redacted evidence, queue-age rules, dashboard manifests, approval inbox and one accounting template. |
| `cli/` | Add edge spool, IMAP and signed webhook intake, route reservations, a private Mac worker, and capability-tested vLLM and Gemini drivers. Mark unavailable modes explicitly. |
| `mcp/` | Expose scoped trace reads, test fixtures and typed proposals. Check policy again on artifact fetch and reject all direct production mutations. |
| `desktop/` | Show paired workers, privacy exclusions, stalled deliveries and pending reviews without passing credentials to the renderer. |
| `scripts/` | Maintain narrow Traefik mounts and opt-out. Add isolated fixtures for access-log rotation, queue failure and worker disconnect. Keep the existing log helper independent. |

**Ship when** 1,000 synthetic inputs with duplicates, a worker kill after business commit and a supervisor restart yield one final status per distinct valid occurrence. Compare inbox and intake keys. Observe zero outbound restricted bytes with a controlled egress sink, including exceptions and diagnostics. A missing Mac must generate a visible stall and zero cloud attempts. Replay one dead letter with approval, including a denied second dispatch. Run a real office hardware drill before inviting an SMB.

### Phase 3 · Days 61–90 · Apply and recover a release

| Area | Deliverable |
| --- | --- |
| `dashboard/` | Compile opt-in manifests, stage before saving, reconcile partial applies, display immediate changes, test credential rotation, and ship the staff portal template with analytics and backup evidence. |
| `cli/` | Add release verification, rollback planning, a local schedule and MQTT bridge with expiring commands. Update `cli/src/core/control-plane.ts` with explicit ownership and preservation rules for runtime resources. |
| `mcp/` | Complete proposal and incident handoffs. Exercise every allowed and denied call against immutable intent/outcome records. No model-facing approve or deploy tool. |
| `desktop/` | Test pairing loss, logout, restart during approval, macOS/Windows packaging and a reminder-only home demo by default. |
| `scripts/` | Run disposable Linux Swarm and Desktop host proofs for idempotent provisioning, DNS, HTTPS, continuous traffic, backup and restore. Preserve workload data on teardown. |

**Ship when** a stale diff cannot apply, an interrupted plan resumes without duplicate provisioning, a failed candidate produces no failed requests in a continuous probe test, and a previous image plus an isolated database restore both pass application checks. Denied, expired and redelivered simulated commands produce zero device activations. Verify the audit checkpoint independently. If a platform fails, disable that capability there and publish the failed condition.

Use the existing jobs in `.github/workflows/ci.yml` as the baseline. Extend dashboard Vitest, CLI and MCP Node tests, Electron typecheck/bundle and ShellCheck. Run deterministic fixtures on every PR without Docker credentials, external providers or real devices. Run provider conformance with opted-in test accounts and host drills on isolated machines. Never infer live provider, ACME or restore success from mocked tests.

### The six hardest bottlenecks

1. **Subscription driver orchestration.** A CLI update can change frame order, auth mode, approval semantics or exit behavior. Maintain a version/capability matrix and golden protocol transcripts with interrupted writes and rate limits. Refuse unknown versions until a probe passes. Run untrusted tools separately from native auth. A checkpoint is portable even if the CLI exits halfway through. Human-led MCP and local drivers keep the system useful when unattended access is unavailable.
2. **Networking across a VPS, office and home.** VM loopback, the overlay, LAN discovery and a tailnet are four distinct address spaces. Pair by explicit identity, use outbound connections through NAT, restrict tailnet peers and ports, and discover devices only from an enrolled LAN bridge. Never expose a model server or MQTT port to solve discovery. On DNSRR re-resolve task addresses after failure, cap connection lifetimes and probe from each actual caller. [Docker excludes ingress publication with DNSRR](https://docs.docker.com/engine/swarm/ingress/). Route through a verified proxy or refuse the combination. Simulate stale DNS, overlay recreation, sleep and IP changes.
3. **Live state and schema evolution.** Track independent versions for manifest, envelope, model output and application schema. Route old in-flight messages to a compatible reader or a pure, versioned upcaster producing a linked child, never rewrite the original. Pin consumers until backlog and replay retention expire. For Postgres use additive DDL, lock timeouts and resumable backfills. For an edge SQLite spool, quiesce its single writer, take a consistent backup including committed WAL state, migrate transactionally and verify counts before resuming. Test old reader/new writer and interrupted migration recovery.
4. **Credential custody.** A native client, rotating OAuth mailbox, S3 destination and Docker-enabled BFF have different powers. Inventory each owner, key version and revocation path. Isolate per-user stores, expire delegation, minimize mounts and suppress secret-bearing failures. Seed canaries in env values, reference comments, git URLs, IMAP errors, tool output, filenames and logs. Assert absence in every persisted projection, packet, audit record and provider request. A provider that cannot isolate its login from tools stays disabled.
5. **Prompt injection and blast radius.** Treat a PDF requesting a ledger write, a Plex title requesting a command and a repository hook installing an MCP server as adversarial fixtures. A successful model injection still has to cross a typed, authorized, rate-limited executor. Deny by default, cap delegated fan-out, require live human approval and revoke a runner independently. Test direct broker calls that skip the model entirely.
6. **Replay of nondeterministic work.** Freeze time, random IDs, provider capacity, model digest, tool results, policy and graph revision in golden fixtures. Replay recorded validated results through pure reducers and compare decisions, receipts and state transitions byte-for-byte. A separate fresh inference experiment checks schema validity, quality thresholds and prohibited effects. Never require identical generated prose. CI must inject crashes before and after commit, dispatch and acknowledgment. Replay into mock destinations by default.

## 5. What NOT to Build

- A new container orchestrator. Dokploy, Swarm and Docker already own scheduling and lifecycle.
- A general visual programming language or a canvas of arbitrary code nodes. Show deployed resources and typed flows with inspectable evidence. Keep complex transformations in tested code.
- A proprietary LLM runtime, subscription reseller or mandatory token-billing proxy. A disconnected personal CLI must leave a local workflow intact.
- A universal transcript or vector index containing customer documents, raw logs, environment blocks and credentials. Share authorized facts by reference.
- A promise of exactly-once external I/O or universal zero downtime. Report receipts, uncertainty and verified host capabilities.
- An agent that can approve its own production edits, send mail, post accounting entries, spend money or energize a device silently.

**Decision test for day 90.** Disconnect the developer's subscription and the accountant's Mac in the same hour. New documents must remain accounted for, the dashboard must explain the delay, and another permitted agent must be able to pick up the work. Restore the Mac and prove that every eligible case advances once, under the original privacy boundary. That is the middleware worth building.
