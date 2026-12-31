# Which workloads can move between linked computers?

**Start with the operation the user needs to keep working.** Reading an article, saving a draft and publishing it on schedule have different failure modes. Test each separately before routing live work to a second computer.

[Linked computers](linked-computers.md) routes requests to explicitly approved endpoints. Both copies must already be installed. The relay does not move a container, replicate its disk or promote a database. Clients need a way to reach the surviving computer if their usual one is down.

## Decide what to enroll

| Workload | Decision | What to verify first |
| --- | --- | --- |
| Read-only HTTP API | Candidate for the app relay | Both copies serve equivalent data. GET and HEAD have no side effects. Readiness exercises the underlying dependency. |
| PostgREST over PostgreSQL | Candidate for the protected write path | Both read endpoints work. Every writer endpoint targets the same primary for that database. Its synchronous standby, database guard and role grants pass the checks below. |
| Local text inference | Candidate for the inference relay | Both machines can load the approved model independently. Match model revision, prompt template, context limits and supported options. Run a known prompt on each. A listening port alone is insufficient. |
| Ghost or WordPress with MySQL | Hold publishing and administration | Replicate the database and uploaded content together. Match themes, plugins and signing settings. Keep one scheduler. A separately built, read-only article API can be tested first. |
| Umami, Plausible or Grafana | Separate queries from collection | Check dashboard state, PostgreSQL, any ClickHouse event store, and buffering on the collector. Reconcile a known event ID and its aggregate before moving ingestion. |
| NocoDB or a Supabase stack | Hold the full stack | Inventory metadata, data tables, authentication, object storage, realtime connections and jobs. A working table query proves only that query. Test file and row access under the intended user role. |
| Vaultwarden or other credential stores | Hold until an isolated restore works | Recover the database, attachments and required keys together. Test using a disposable account. Never send real vault data through a generic health check. |
| n8n, scheduled work or queue consumers | Hold automatic execution | Bind each schedule to one active owner. Preserve execution history, queue state and credentials. Test a crash between the external effect and recording completion. |
| Uptime Kuma or Docker-aware monitors | Keep independent or designate one notifier | A second monitor can send duplicate alerts. A Docker socket on the other host sees a different engine. Verify each monitored target and notification owner. |
| Redis, MySQL, ClickHouse or MinIO | Use the service's own replication and recovery path | Distinguish a disposable cache from a queue, database or object store. Test actual data and retention behavior after losing a host. The HTTP relay does not implement these storage protocols. |
| Switchyard, Dokploy or reverse proxies | Keep the control plane separate | Preserve deployment metadata, routes, secrets, local mounts and engine ownership. Rehearse a restore in isolation before any planned handoff. |

An exited container may be a replaced Swarm task or an intentionally retired service. Confirm the desired deployment and owner before starting anything. The absence of a writable mount does not establish that an app is stateless. It may write to its container filesystem, another service or an external API.

## Check the request contract

The [app relay](../scripts/cluster/app-relay.mjs) accepts local API clients with a per-app key. It rejects browser-origin requests. It forwards only `Content-Type` and `Idempotency-Key` from request headers and only `Content-Type` from response headers. The relay key authenticates the caller to Switchyard and is never forwarded. Use a separate integration for browser sessions, upstream bearer credentials, redirects, WebSockets, compressed responses or large transfers.

Allow at most 2 MiB per request and 8 MiB per response. Use a small, side-effect-free health response that completes within two seconds. Keep the direct endpoints private. An app relay key cannot protect a backend that other clients can contact directly.

For example, test `GET /articles?limit=1` against two copies of a published catalog. Verify that the article revision and content hash match. Stop only the disposable preferred API and repeat through the relay. Check the `X-Switchyard-Computer` response header and the returned revision. Do not enroll a GET route that also sends mail, records a billable event or starts a job. GET and HEAD may be attempted on the other backend.

## Protect database writes

The [PostgreSQL setup](../scripts/ha/pg-provision.mjs) and [PostgREST setup](../scripts/ha/postgrest-provision.mjs) are for an isolated trial. The two database pairs have different primaries. Each pair has exactly one writable database. A second HTTP writer reaches that same primary through the private tunnel. Losing one HTTP process can leave writes available. Losing a database host or the required replication path should block new protected writes.

1. Confirm both installations point to the intended database system and use the same schema. Keep the standby read-only. Check the expected replication slot, streaming sender, synchronous status and application role. Require a named synchronous standby and `synchronous_commit=remote_apply` on the actual writer connection. The setting alone provides no remote guarantee without a configured standby. See [PostgreSQL commit durability](https://www.postgresql.org/docs/16/runtime-config-wal.html).
2. Check `GET /entries?limit=0` for a successful empty read. Separately require `GET /rpc/writer_ready` to return HTTP 200 and JSON `true` on each approved writer path. A direct standby should return HTTP 503 with code `PT503`. Keep the database pre-request guard enabled. A health probe and a later write can race.
3. In an isolated test, send `POST /entries` with a fresh client-generated UUID in `id` and a known string in `body`. After HTTP 201, read `GET /entries?id=eq.<id>` from the other copy. Compare the exact row. Repeat with the preferred HTTP process unavailable while both databases remain synchronized.
4. Interrupt the trial replication path. Confirm a previously acknowledged row is readable and a fresh write is refused. On reconnect check both IDs and the replication position. If a write timed out after dispatch, its outcome is unknown. Look up the original ID on the authoritative database before deciding whether to retry. Forwarding an idempotency key alone does not deduplicate a write.

Never promote a standby because a heartbeat disappeared. First prevent the old primary from accepting writes, verify the chosen recovery point and ensure the old primary can only return as a replica. See [PostgreSQL failover](https://www.postgresql.org/docs/16/warm-standby-failover.html). An independent voter may coordinate ownership, but it holds no application data unless explicitly configured to do so. Keeping two durable copies of every new write while either data host is offline requires another durable data target.

## Move one scheduled job

For a daily report, use a stable occurrence key such as `daily-report/2030-01-15` in the schedule's agreed time zone. Enforce uniqueness in durable storage. Record the job and a pending delivery together in one transaction. A worker must prove it still owns the current lease before committing. Use the same occurrence key for the external provider's deduplication mechanism where supported.

Run the replacement with triggers disabled. Simulate losing the first worker immediately after the provider accepts the report. On the survivor, reconcile the receipt before sending anything. If the provider cannot confirm the outcome or deduplicate a retry, hold that occurrence for review. Only enable the new scheduler after the previous owner is fenced off. Verify one delivery, one completion record and no duplicate when the old host returns.

## Cut over and roll back

- Inventory the image revision, supported CPU architectures, memory at peak load, persistent writes, secrets, dependencies, scheduled tasks and ingress for each service. Test both machine architectures. A healthy Docker Engine does not establish Swarm manager quorum. [Docker's quorum guide](https://docs.docker.com/engine/swarm/admin_guide/#maintain-the-quorum-of-managers) explains why two managers cannot lose one and keep scheduling.
- Restore a tested backup in a separate environment. Switchyard uses SQLite for conversations, settings and approvals. Use the online backup path and preserve the associated session secret independently. Dokploy also needs its database, configuration, service definitions and secrets. The [backup and recovery implementation](../dashboard/backup/backup.sh) can replace live resources during a full restore. Never run a restore automatically on a missed heartbeat.
- Start with disposable records and external effects disabled. Test each host offline, a network split, simultaneous restart, and a stale host rejoining. Record the last acknowledged operation, first successful read, first safe write and any uncertainty. A process-stop drill alone does not demonstrate power-loss recovery.
- Move real traffic only after the owner accepts the measured recovery time and any possible data loss. To roll back, pause new writes, reconcile acknowledged operations and pending deliveries, then direct clients to the sole verified current writer. Preserve both histories if they disagree.
