# Backup storage

The backup scheduler runs inside the dashboard. A server operator grants each account access to specific snapshot exporters. A schedule alone cannot read a database, volume, file or executable. A missing grant or storage error marks the job failed.

## Choose a backup mode

Open **Health & Backups → Backups** (`/backups#backup-mode`) and expand **What does this store?** to compare the two modes. The mode sets the starting **Backup type** for a new schedule. Changing it leaves existing schedules and drafts with a target name untouched.

- **Back up Data only** is the default and starts with Postgres. Choose your core databases and file volumes. Each exporter copies the entire source, including any settings or logs stored there.
- **Back up Everything** starts with a Docker volume and **needs extra setup**. Switchyard schedules only databases and volumes. For app configuration, environment variables, workflows and full logs, arrange separate secure copies of anything outside those sources.

In either mode, create one schedule per registered Postgres database, Redis database or Docker volume. In Simple, expand the sections below the schedules to check a restore plan, replace signing keys or review activity. Pro opens these sections by default.

## Set up the dashboard host

1. Sign in with the account that owns the schedules. Under **Backup schedules**, expand **Set up storage with your administrator before enabling backups** and copy the 64-character account scope. You can also get it from `GET /api/dr-backups`. Use the same account when configuring schedules.
2. Mount a dedicated persistent directory with mode `0700` owned by the dashboard user. Set `SWITCHYARD_BACKUP_DIR` to its absolute path inside the dashboard container. The filesystem must support hard links. Keep this directory outside the application and public web roots.
3. Generate a separate 32-byte random key with `openssl rand -hex 32`. Supply it as `SWITCHYARD_BACKUP_KEY` through the host's secret manager. Keep a protected, independent copy for disaster recovery. Changing this value affects future backups. Retain each old key until all its backups have expired.
4. Mount one trusted executable per source in a read-only directory. Use canonical absolute paths with no symlinks. Only root or the dashboard account should own these files and their parent directories. Prevent other users from modifying them. Each executable accepts **no arguments**, receives only a fixed `PATH` and `NODE_ENV=production` and runs from its own directory. Use dedicated read-only credentials in mounted files. Never pass credentials through dashboard fields. Avoid giving exporters control of the Docker socket.
5. Set `SWITCHYARD_BACKUP_SOURCES` to a JSON array like the following. Replace the sample scope and paths with the actual values. Each combination of scope, kind and target must be unique.

```json
[
  {"scope":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","kind":"postgres","target":"bookings","exporter":"/opt/exporters/bookings"},
  {"scope":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","kind":"redis","target":"queue","exporter":"/opt/exporters/queue"},
  {"scope":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","kind":"volume","target":"photos","exporter":"/opt/exporters/photos"}
]
```

6. Restart the dashboard and create a schedule with the matching kind and target. Check for a verified run before relying on the schedule. Replicate completed `.syb` files and their original names to a separate failure domain.

Remove the matching source grant and restart the dashboard to revoke an account's access. Do this when someone changes roles or leaves your organization. The scheduler checks the grant on export and before deleting expired copies, including retries. Removing a schedule leaves existing files in storage. Make a separate plan for archiving or removing those files.

## Export contract

Write a single complete snapshot to standard output and exit with status zero. Use a fixed Postgres dump, a completed Redis RDB snapshot or a consistent archive of a named volume. For example, an operator can mount a read-only executable for a volume snapshot with the following content. It requires a consistent, read-only source mounted at `/snapshots/photos`.

```sh
#!/bin/sh
exec tar -C /snapshots/photos -cf - .
```

The dashboard ignores standard error. Empty output, a nonzero exit, output larger than 16 GiB or an export exceeding five minutes fails the run. Use an external backup system for larger sources. This adapter captures full snapshots. For recovery between snapshots, manage the Postgres write-ahead log archive separately and include those segments in the point-in-time restore check.

## Verify and recover

The adapter writes a private temporary file, flushes it, and compares SHA-256 of the encrypted stream with a fresh read before publishing it. Retention removes only the matching account, schedule and run. Keep the original basename `scope.scheduleId.runId.syb`, which also authenticates the file's identity. The file contains four ASCII bytes `SYB1`, a 12-byte nonce, AES-256-GCM ciphertext, then a 16-byte authentication tag.

On an isolated recovery host, use the original 32-byte key and the exact UTF-8 basename as GCM associated data. Authenticate the entire stream before using any decrypted data. Verify the recovered format with the appropriate database or archive tool and test it on an isolated target. The dashboard's dry run checks the supplied manifest and disk estimate. It never decrypts or restores production data.
