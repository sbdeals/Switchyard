# Three-machine PostgreSQL exercise

This drill uses a new PostgreSQL 16 database, a PostgREST container on each
desktop and the paired `switchyard-small` inference endpoints. The Linux VM
holds a **full synchronous database replica**. It receives synthetic test
records only. The [etcd election exercise](raft-drill.md) is independent.

## What the test proves

1. The Mac starts as primary. Its Dockerized application acknowledges two
   inserts through one authenticated loopback URL. Windows and Linux must
   both replay the writes before the client receives success.
2. The drill stops the Mac companion and kills just the trial app and database.
   A separate monitor checks that the exact former primary exited with code
   137, cannot restart automatically, and has the same start time as the
   observed writer. It checks the candidate's system identifier, timeline
   and replay position before promotion. SSH failure alone permits no promotion.
3. Windows promotes its existing standby. The Linux standby follows that new
   timeline and must report synchronous streaming before the gate reopens.
   The client uses the same URL for four more writes. The surviving computer
   must answer a fresh model request locally. Both copies must match every
   acknowledged ID and value.
4. The stopped writer's disposable volume is replaced with a new verified
   base backup. Once both standbys are synchronous, the client writes again
   and compares all copies. Windows then fails and the Mac takes over using
   the same procedure.
5. With both computers back, the drill disconnects both private Linux WAL
   forwards. A write must return HTTP 503. It reconnects Linux, verifies that
   the rejected row is absent everywhere and writes one final row. A passing
   run includes 15 distinct committed records with identical ordered contents.

The return path rebuilds a standby. It does not immediately switch the writer
back. The supervisor never retries an ambiguous insert. The database uses
[`remote_apply`](https://www.postgresql.org/docs/16/runtime-config-wal.html)
throughout the protected workload. Clients can see a temporary interruption
while routing is closed. In-flight inference sessions do not move.

## Run on disposable resources

- Use the [paired trial](README.md) on Windows and macOS with both companions
  online, the pinned PostgREST images and the same Linux amd64 PostgreSQL
  image from `pg-trio.mjs` on all hosts. The Mac needs amd64 emulation.
  The controller runs Node 24.12 or later on Windows. It stops and restarts
  each enrolled trial companion, briefly interrupting that companion's other
  services. Run during a maintenance window.
- Use a trusted Linux amd64 machine with local Docker access. The Linux
  database runs on the host network and listens on 127.0.0.1 only. Reserve
  TCP 49801–49803 and 49811–49812 on loopback. Do not open a firewall.
  Keep other users and untrusted applications off these machines. Local
  PostgREST backends are directly accessible on loopback during the test.
- Prepare a private SSH profile outside the checkout using the
  [mesh format](raft-drill.md). The `stage` properties are optional for
  this exercise. Pin the Linux host key independently on each desktop and
  use separate expiring identities in user-only directories. Allow remote
  loopback forwarding of 49801 from Windows and 49802 from the Mac on Linux.
  The pre-existing pinned `macmini` alias must allow both directions of
  loopback forwarding. Never place private keys or connection strings in JSON.

```powershell
node scripts/ha/trio-drill.mjs $profilePath
```

Keep the JSON event log outside the checkout. Each `matched` event records
the expected count, participating copies and SHA-256 of the ordered records.
Only a final `verified` event indicates that both rounds and cleanup succeeded.
The script removes its own trial containers, volumes, private Docker networks,
credential files and tunnels. If the controller itself dies, inspect the
recorded run ID and resource labels before manual cleanup. Check that both
paired companions are online. Remove temporary SSH authorizations and release
the temporary host after testing.

## Limits

The control plane and SSH stay online while the workloads fail. This exercises
real database and process loss on three hosts, without powering off either
computer. A disconnected machine cannot provide the Docker stop evidence
this supervisor requires. A permanent deployment would need independent
[fencing](https://www.postgresql.org/docs/16/warm-standby-failover.html),
an available controller and client route, and a durable third copy. Do not
point this drill at an existing volume. It does not migrate arbitrary Docker
apps, writable folders or production databases. Keep tested backups separately.
