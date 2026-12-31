# Paired Docker and inference drill

For a writable desktop takeover with a third synchronous replica, see the
[three-machine PostgreSQL exercise](trio.md). The persistent pair below keeps
its existing two-copy policy when the temporary third host is offline.

The two hosts run independent Docker engines. Each hosts two PostgreSQL instances with separate volumes, two PostgREST endpoints reading those local instances, and an additional PostgREST endpoint connected to the other host's primary. Each host also runs a native, CPU-only model through its own LM Studio runtime. Only the explicitly enrolled routes participate.

## Using the installed pair

Open **Switchyard - Linked computers → Work and models**. Copy a key only to a trusted local API client. A key belongs to one endpoint, computer and pairing. Use the matching local URL and HTTP `Authorization` header with scheme `Bearer`. Never put the key in a URL. Closing the page leaves the services running. Pausing sharing stops the relay and the dedicated replication connections. Re-enable both sides to resume.

| Local client URL | Preferred service | Fallback |
| --- | --- | --- |
| `http://127.0.0.1:49630/entries` | Windows PostgREST | Mac PostgREST |
| `http://127.0.0.1:49631/entries` | Mac PostgREST | Windows PostgREST |
| `http://127.0.0.1:49632/v1` | Peer text model | Local text model |

Each app route has its own database. The response header `x-switchyard-computer` identifies the backend relative to the calling computer. Local clients can reach the survivor through its own loopback endpoint. No LAN listener, DNS change or load balancer is provisioned. A client running on a powered-off host cannot continue there.

### What happens during failure

| Event | Result |
| --- | --- |
| A web process stops | The other PostgREST instance can read the standby and send new writes to the same healthy primary, provided both database copies are synchronized. |
| A computer, primary database or required replication link stops | Reads can use the surviving local copy. New protected writes return HTTP 503 when readiness fails. There is no automatic promotion. |
| Connection loss after a write starts | The result may be unknown. The relay never resends that write. Reconcile the original entry ID before resubmitting. |
| A model stops | New requests check the exact model alias. A buffered text request can use the other instance before any output reaches the caller. Tool calls, in-flight agent actions, model memory and audio sessions do not migrate. |
| Both computers reconnect | PostgreSQL replays outstanding WAL. The app checks the expected replica, physical slot, streaming state and synchronous commit policy before allowing writes. |

PostgreSQL uses a named synchronous standby with [remote_apply](https://www.postgresql.org/docs/16/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT). Acknowledged trial writes have been applied to durable storage on both sides. A prolonged outage can exceed the per-slot 512 MiB WAL retention setting and require a new base backup. Avoid treating a replica as an independent backup. Deletions and other changes also replicate.

The app and database backends are on loopback and an isolated Docker network. Other local processes can reach the test APIs directly. Use synthetic data only. The relay authenticates the client on its own ports and never forwards that key. The paired relay uses certificate pinning and the existing SSH tunnel. It accepts a fixed mapping and bounds requests to 2 MiB and responses to 8 MiB.

## Rechecking this installation

The following commands run from a trusted checkout on the Windows controller. They require the enrolled Mac SSH alias, the original trial owner marker and both running Docker Desktop engines. The first three commands inspect state.

```powershell
node scripts/ha/pg-provision.mjs status
node scripts/ha/postgrest-provision.mjs verify
node scripts/ha/postgrest-provision.mjs writers-verify
```

The next commands deliberately interrupt **only** the labeled trial containers and the linked companion. Run during a maintenance window for the pair. The test writes random IDs, reads them back through the other host, verifies read-only behavior when a host disappears, and checks return to service. Test rows stay available for inspection.

```powershell
node scripts/ha/service-drill.mjs both
node scripts/ha/service-drill.mjs crash
```

The crash drill temporarily disables restart for the five verified trial container IDs on one machine, sends SIGKILL and checks the PostgreSQL exit codes. Its cleanup restores the original restart policies, starts the original containers and restarts the companion. A disconnected administrative session or power failure during a drill may require operator recovery.

## Provisioning another disposable pair

1. Set up [Linked computers](../../docs/linked-computers.md) and the existing verified SSH alias. This drill expects the Windows controller to reach `macmini` and both accounts to use Docker Desktop's `desktop-linux` context. Use the exact PostgreSQL 16 image index and Linux amd64 manifest checked by `pg-provision.mjs` on both machines. The Mac needs working amd64 emulation. Stage the pinned multi-architecture PostgREST image from `postgrest-provision.mjs` on both.
2. For the managed model, install the [publisher's Qwen2.5 0.5B Instruct Q4_K_M artifact](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/blob/main/qwen2.5-0.5b-instruct-q4_k_m.gguf) in the account's Cluster directory. Match the SHA-256 in `model-host.mjs`. Add a private `model-host.json` with keys `model` set to `switchyard-small`, `port` set to 19080, `slots` set to 1, `backend` set to the installed compatible LM Studio backend directory name and `sha256` set to that digest. Installation and model downloads never come from a peer request.
3. From each checkout run `node scripts/ha/enroll.mjs trial "<exact paired computer name>"` once. Restart both companions. The initiating host supplies restricted bidirectional loopback forwards from 49621 to 49620 and 49623 to 49622. Each host uses new per-pair credentials. Enrollment refuses an existing file.
4. On Windows run `node scripts/ha/pg-provision.mjs all` followed by `node scripts/ha/postgrest-provision.mjs up` and `node scripts/ha/postgrest-provision.mjs writers-up`. Verify both pairs before exercising either drill. Never point these scripts at a production volume.

For live deployments follow the [workload guide](../../docs/failover-compatibility.md). For an independent experiment with leader elections and loss of quorum, see the [Raft drill](raft-drill.md). The election test does not fence PostgreSQL writers. A production promotion needs [fencing](https://www.postgresql.org/docs/16/warm-standby-failover.html) and enough independent durable storage to preserve the chosen commit guarantee.
