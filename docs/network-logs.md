# Deployment HTTP request logs

`switchyard up` enables HTTP logs by default for local Dokploy installations. It merges the required Traefik static configuration, adds bounded retention, and gives the dashboard a narrowly scoped read-only log mount. Existing installations converge on the next `up`; an unchanged configuration leaves Traefik and the dashboard running. When `up` switches the logs on, it says what is recorded, where, and how to stop it.

HTTP logs are an extra. If they can't be set up, for example because Docker Hub refuses the download of `node:22-alpine`, `up` says why, leaves them off and goes on with everything else. The next `up` tries again. Traefik only records requests while the retention helper runs: if the helper doesn't start, the `accessLog` block is taken out again.

The deployment drawer itself only reads logs. Opening **Network (HTTP) Logs** never changes host configuration, connects over SSH, or reads a browser-selected path. No real host was contacted during implementation.

## Automatic setup

Run on the Dokploy host:

```sh
switchyard up
switchyard status
```

The default static configuration added to `/etc/dokploy/traefik/traefik.yml` is:

```yaml
accessLog:
  filePath: /etc/dokploy/traefik/dynamic/switchyard-access/access.log
  format: json
  bufferingSize: 100
  fields:
    headers:
      defaultMode: drop
```

The merge preserves existing configuration, comments where possible, and compatible `accessLog` settings. It backs up the original static configuration to `traefik.yml.switchyard-http-logs.bak` before the first change, and restarts Traefik only when that configuration changes. Then it checks for five seconds that Traefik stays up. If it doesn't, `up` puts the previous configuration back, restarts Traefik again, saves HTTP logs as off and says so; `switchyard up --http-logs` tries once more. A pending marker retries an interrupted restart on the next `up`. Repeating a successful `up` does not append another block, restart Traefik, or overwrite the backup. Existing incompatible custom paths or non-JSON formats are preserved; setup reports why it could not connect the reader instead of replacing the operator's choices.

Before each change, a private `traefik.yml.switchyard-http-logs.pending` snapshot also captures the latest operator configuration. A failed write attempts to restore those bytes in place. If restoration fails, setup reports the recovery path; restore that snapshot before restarting Traefik. The first backup may predate later operator edits. Successful updates remove the temporary snapshot.

For the dedicated default, the dashboard receives:

```yaml
environment:
  SWITCHYARD_NETWORK_LOGS: "1"
  SWITCHYARD_NETWORK_LOGS_PATH: /var/log/switchyard-traefik-access/access.log
volumes:
  - /etc/dokploy/traefik/dynamic/switchyard-access:/var/log/switchyard-traefik-access:ro
```

This dedicated subdirectory is inside Dokploy's existing Traefik `dynamic` mount, so Traefik can write the file without replacing its container or changing its mounts. The dashboard sees only `switchyard-access`, never the parent directory or its `acme.json` private keys. New log directories use mode `0700` and log files use `0600`; the default Traefik and dashboard containers run as root. Custom non-root containers need operator-managed permissions on the dedicated logs.

These environment variables and the mount participate in the dashboard's configuration hash. The first `up` that connects logs recreates the dashboard; subsequent unchanged runs do not. `switchyard status` reports **HTTP logs: on/off** from the running dashboard's environment and read-only mount. An **on** status confirms that connection, not that the file already contains requests or that the retention helper is healthy.

On Docker Desktop, provisioning accesses the paths through the Docker daemon, not the macOS or Windows filesystem. HTTP request traffic needs Traefik: use the existing `switchyard local-ingress up` workflow for local routing. `switchyard up` can prepare logging before local ingress starts, and then says that nothing is recorded yet; there are no request rows until traffic reaches that proxy. Local ingress remains HTTP-only with its existing loopback ports and security settings.

The standalone Linux `scripts/dokploy-up.sh`, which `make up` runs, and `scripts/local-ingress.sh` also configure logging and retention, unless you have switched HTTP logs off with the CLI. Pass `--no-http-logs` to `dokploy-up.sh`, or set `SWITCHYARD_HTTP_LOGS=0`, to skip that script's logging setup for the invocation. Use the CLI to stop a recording that already runs, persist the opt-out and converge the dashboard mount.

### Opt out or re-enable

```sh
switchyard up --no-http-logs
switchyard status
```

The opt-out is saved, so a later plain `switchyard up` keeps HTTP logs off. It takes Switchyard's `accessLog` block out of `traefik.yml` again, or puts back what was there before, restarts Traefik once and removes the retention helper, so Traefik no longer records requests. The dashboard loses its reader environment and log mount. What was recorded before stays in `/etc/dokploy/traefik/dynamic/switchyard-access`; delete that folder if you don't need it.

Only settings that are exactly as Switchyard wrote them are removed. If somebody changed it, `up` leaves it and the retention helper in place, and says how to stop the recording by hand. A log that was set up in another way, for example with Dokploy's Requests page, stays as it is.

To connect the reader again:

```sh
switchyard up --http-logs
```

## Retention and isolation

A `switchyard-http-logs` companion container uses `node:22-alpine` to check the log once per second. It has no network access or Docker socket. Its writable mount is limited to the dedicated access-log directory; it does not mount Traefik's whole configuration directory.

The default size threshold is **10 MiB**. It keeps at most one capped archive, so the active log and archive normally use roughly **20 MiB** in total. Rotation copies retained content and truncates the active file in place, keeping Traefik's open descriptor valid. Partial records at the copy/truncation boundary can be lost; this is a recent-traffic view, not an audit archive. The dashboard reads only the active file.

This is a best-effort retention bound, **not a filesystem quota**. A traffic burst can exceed the threshold between checks, and logs can grow while the companion is stopped or unable to write. Operators should monitor the companion and disk space, and use host filesystem quotas when a strict disk limit is required. The Traefik buffer bounds queued records; it is not the disk retention limit.

Headers and query strings are omitted from dashboard results, but the host's raw access log may still contain them. Review any existing Traefik logging fields and retention requirements before exporting or retaining raw files.

## Existing Dokploy Requests logs

Dokploy's Requests reader in v0.30.10 expects `/etc/dokploy/traefik/dynamic/access.log`. The dedicated default can therefore leave that page empty even while Switchyard shows requests. The safer default isolates access logs in the `dynamic/switchyard-access` subdirectory; its narrow dashboard mount excludes neighboring files such as `dynamic/acme.json` certificate private keys. Do not mount the entire `dynamic` directory into the dashboard to make the Requests page work.

If an operator already enabled JSON logging to `/etc/dokploy/traefik/dynamic/access.log`, `switchyard up` uses that log as it is. It mounts **only that file** read-only at `/var/log/switchyard-traefik-access/access.log`, without exposing its neighboring files. Switchyard never shortens this log and runs no retention companion for it. Dokploy itself keeps its last 1,000 lines each night, unless that is switched off in Dokploy.

If something else replaces that file, a single-file mount keeps showing the old one. Some older Dokploy versions do this in their nightly cleanup; v0.31.12 and v0.31.13 rewrite the file in place. If the old file was deleted or overwritten, the tab says that the server started a new request log. If it was only renamed, the tab goes on showing the old requests. Rerun `switchyard up` after such a change; the file identity participates in convergence so the dashboard remounts the replacement. If you rotate this log yourself, prefer in-place truncation. The dedicated directory mount follows replacements when the dashboard reopens the log.

Older manually configured dashboards using `/var/log/switchyard-traefik/access.log` remain supported. When `SWITCHYARD_NETWORK_LOGS_PATH` is unset, the reader first opens the dedicated default and falls back to the legacy mount only if the default is missing. Permission errors, symlink errors, and invalid file types fail closed. An explicit path accepts only the new or legacy fixed container path and never falls back. New installations should use the dedicated mount shown above.

For manual installations, merge the static block, restart Traefik when changed, configure size-based retention, and add the dedicated mount and environment to the dashboard using the normal deployment procedure. Preserve existing settings and ensure the dashboard process can read the file without broadening access to unrelated files.

## Why a mounted file

The original adapter was checked against the official Dokploy **v0.30.10** source:

- The Requests screen uses `settings.readStatsLogs`, an internal tRPC query whose OpenAPI metadata disables the endpoint. `haveActivateRequests` checks for an `accessLog.filePath`; `toggleRequests` writes JSON logging configuration. [Settings router](https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/settings.ts).
- The Requests reader targets the legacy `dynamic/access.log` path. Its default mode streams the first 500 records; a date range reads the entire file synchronously. This does not provide a bounded recent tail. [Traefik log reader](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/traefik/application.ts).
- Application routes encode the app name and domain `uniqueConfigKey` in router/service names. [Application domain generation](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/traefik/domain.ts).
- Compose routes encode the app name, domain `uniqueConfigKey`, and entrypoint, with Docker or Swarm providers. [Compose domain generation](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/docker/domain.ts).

Switchyard uses the bounded local-file adapter instead of guessed REST endpoints or the unbounded tRPC reader. A future bounded, authorized Dokploy API could replace this adapter.

## Scope and limits

- Each read revalidates the current user's workspace and verifies that the deployment belongs to the requested service before opening a file. Responses are private and never cached.
- Only services with `serverId === null` are eligible. Remote servers and unknown server metadata show an unsupported state; their requests are never inferred from a local file.
- Every row must match an exact Dokploy-generated router/service identity and the current domain host and path prefix. Missing domain keys and custom manually managed identities fail closed. Docker Compose, Swarm stacks, and named entrypoints are supported when their metadata is known. Deleted or changed domains may prevent historical matches.
- The time window starts at deployment `startedAt`, falling back to `createdAt`, and ends at the next successful deployment's start. A failed or cancelled deployment is also capped at its recorded finish. Without a trustworthy start, or an end for a failed deployment, the file is not read. These are **service requests during a deployment window**, not proof that a specific image handled them: a previous healthy image can serve while a build runs or fails.
- A known mounted file is opened read-only with no-follow/non-blocking flags and a regular-file check. No shell command, caller-selected path, symlink target or special device is read. Each refresh reads at most the final **2 MiB**, scans at most **10,000 lines**, rejects JSON lines over **64 KiB**, and returns up to **500 matching rows**. Partial first/last records are discarded. Older rows can be absent even if they remain on disk.
- Returned fields are time, method, redacted path, status, duration, and masked client IP. Query strings, fragments, raw headers, router/service details and original JSON never reach the browser. Known service secrets are redacted from path text. IPv4 is reduced to a `/24` network; IPv6 is fully masked. Traefik duration nanoseconds are converted to milliseconds.
- Live follow polls every five seconds while the window remains open. Search and status filters apply to returned rows. Buffered logs can appear with a delay.

## End-to-end verification on a real Dokploy host

Use an operator-controlled test host and disposable service/domain. These steps are a verification procedure; implementation and automated tests do not contact that host.

1. Record the current Traefik configuration and container start time. Run `switchyard up`. Confirm the original configuration backup exists, unrelated settings/comments remain, and exactly one `accessLog` block writes JSON to the dedicated path with a bounded buffer. If JSON logging was already configured at the supported legacy path, confirm that the configuration is unchanged instead. Confirm any Traefik restart corresponds to an actual static configuration change.
2. Check `switchyard status` reports **HTTP logs: on**. Inspect only the dashboard's two `SWITCHYARD_NETWORK_LOGS*` variables and mount metadata; avoid dumping all environment variables because they contain credentials. Confirm the mount is read-only and includes only the dedicated directory or legacy file. With the dedicated log, confirm `switchyard-http-logs` is running with networking disabled and no Docker socket or broader Traefik mount.
3. Record the dashboard ID/config-hash label, companion ID, Traefik start time and backup checksum. Run `switchyard up` again. They should remain unchanged, and the static configuration should remain identical. On Docker Desktop, start local ingress and send traffic through its configured local port.
4. Generate successful, missing-route and application-error requests that reach the service's own router. Include a recognizable test-only token in a query string and header. Allow buffered records to flush, then open the deployment's **Network (HTTP) Logs** tab. Confirm method, path, status and millisecond duration appear. Query/header tokens and full client IPs must be absent from both the UI and its API response. For path redaction, use a disposable value present in the service's configured secrets.
5. Filter `2xx`, `4xx`, `5xx`, search a path, pause follow, refresh, and resume. Confirm new rows arrive only while following or after refresh. Deploy a successful revision and then a deliberately failed revision; check the indicated time bounds and the caveat about an older image serving traffic.
6. Create another service sharing the host with a distinct path. Its requests must not appear in the first service's drawer. Request a deployment belonging to another service or inaccessible workspace; expect `403`. An expired session must return `401`. A remote-server service must remain unsupported.
7. On the disposable host, generate sufficient test traffic to cross 10 MiB. Confirm the companion truncates the active file in place and bounds the archive to 10 MiB, then confirm later requests still appear. Check companion logs for errors. For legacy mode, confirm that the file keeps its contents, and separately test external rename/replacement followed by `switchyard up` and confirm the new file is remounted. A missing/unreadable mount must produce a safe unavailable state.
8. Run `switchyard up --no-http-logs`. Confirm status is **off**, the dashboard has neither reader environment nor log mount, and the tab shows setup guidance. Confirm `traefik.yml` is as it was before step 1, `switchyard-http-logs` is gone, and new requests are no longer written to the log. Repeat plain `switchyard up` to verify the opt-out persists. Run `switchyard up --http-logs` to reconnect and verify new requests again.
