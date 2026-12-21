# Deployment HTTP request logs

The deployment drawer shows a bounded, redacted view of Traefik JSON request logs. It does not enable logging, modify Traefik, connect over SSH, or read a path supplied by a browser. These instructions describe an operator opt-in; no host was contacted or changed during implementation.

## Dokploy API investigation

Verified against the official Dokploy **v0.30.10** source:

- The Requests screen reads `settings.readStatsLogs`; its OpenAPI metadata explicitly disables that endpoint. It is an internal tRPC query, so it is unavailable through this dashboard's existing authenticated OpenAPI client. `haveActivateRequests` checks for an `accessLog.filePath`, while `toggleRequests` writes JSON logging configuration. [Settings router](https://github.com/Dokploy/dokploy/blob/v0.30.10/apps/dokploy/server/api/routers/settings.ts).
- The reader targets `/etc/dokploy/traefik/dynamic/access.log`. Its default mode streams the **first** 500 records; supplying a date range reads the entire file synchronously. This does not provide a bounded recent tail for deployment logs. [Traefik log reader](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/traefik/application.ts).
- Application routes use the app name and domain `uniqueConfigKey` in router/service names. [Application domain generation](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/traefik/domain.ts).
- Compose routes use the app name, domain `uniqueConfigKey`, and entrypoint in both names, with Docker or Swarm providers. [Compose domain generation](https://github.com/Dokploy/dokploy/blob/v0.30.10/packages/server/src/utils/docker/domain.ts).

Because the available API cannot provide this bounded view, Switchyard reads an explicitly mounted local file. It does not try guessed REST endpoints or call the unbounded tRPC reader. A future bounded, authorized Dokploy API can replace this adapter.

## Explicit opt-in on a real host

1. Sign into Dokploy as an operator and enable request logging from **Requests**. Review the host configuration and any Traefik reload requested by the installed Dokploy version. Existing configuration must be merged, not overwritten. In `/etc/dokploy/traefik/traefik.yml`, the relevant static configuration is:

   ```yaml
   accessLog:
     filePath: /etc/dokploy/traefik/dynamic/access.log
     format: json
     bufferingSize: 100
   ```

   Configure header logging conservatively and review retention. The dashboard discards headers and query strings, but the host file can still contain them.

2. On the **same host** as the local Dokploy services, give the dashboard a read-only directory bind mount and opt-in environment variable. Example additions to the dashboard's existing Compose service:

   ```yaml
   environment:
     SWITCHYARD_NETWORK_LOGS: "1"
   volumes:
     - /etc/dokploy/traefik/dynamic:/var/log/switchyard-traefik:ro
   ```

   Preserve all existing environment and mounts. A directory bind allows rotation to replace `access.log`; a single-file bind may stay attached to an old inode. Ensure the dashboard process can read the file without broadening permissions for unrelated users. Restart the dashboard using the operator's normal release procedure.

3. Configure retention under Dokploy's **Web Server → Request Logs Cleanup**. Dokploy documents a scheduled cleanup that retains the last 1,000 entries; old deployment traffic may therefore be unavailable. [Official cleanup documentation](https://docs.dokploy.com/docs/core/web-server).

4. To disable the dashboard reader, remove `SWITCHYARD_NETWORK_LOGS=1` and the mount. Disable host request logging separately in Dokploy if desired.

## Scope and limits

- Each read revalidates the current user's workspace and verifies that the deployment belongs to the requested service before opening the file. Responses are private and never cached.
- Only a service with `serverId === null` is eligible. Remote servers and unknown server metadata show a clear unsupported state; their requests are never inferred from a local file. Configure a separate adapter before supporting remote host logs.
- Every row must match an exact Dokploy-generated router/service identity **and** the current domain host and path prefix. Missing domain keys and custom manually managed Traefik identities fail closed. Docker Compose, Swarm stacks, and named entrypoints are supported when their metadata is known. Deleted or changed domains may prevent historical rows from being matched.
- The window starts at deployment `startedAt`, falling back to `createdAt`, and ends at the next successful deployment's start. A failed or cancelled deployment is additionally capped at its recorded finish. Without a trustworthy start, or an end for a failed deployment, the file is not read. These are **service requests during a deployment window**, not proof that a specific image handled them: a previous healthy image may serve requests while a build runs or fails.
- The fixed mount is opened read-only with no-follow/non-blocking flags and a regular-file check. No shell command, caller-selected path, symlink target or special device is read. Each refresh reads at most the final **2 MiB**, scans at most **10,000 lines**, rejects JSON lines longer than **64 KiB**, and returns up to **500 matching rows**. Partial first/last records are discarded; rotation is followed by reopening the file. Older rows can be absent even if they remain on disk.
- Returned fields are time, method, redacted path, status, duration, and masked client IP. Query strings, fragments, raw headers, router/service details and the original JSON never reach the browser. Known service secrets are redacted from path text. IPv4 is reduced to a `/24` network; IPv6 is fully masked. Traefik duration nanoseconds are converted to milliseconds.
- Live follow polls every five seconds while the time window remains open. Search and status-class filters apply to the bounded returned rows. Buffered Traefik logs can appear with a delay.

## End-to-end verification

Use a disposable test service/domain on an operator-controlled Dokploy host:

1. With the opt-in absent, open a deployment's **Network (HTTP) Logs** tab. Verify the setup empty state and instructions, and confirm that no host configuration changes.
2. Opt in as above. Generate successful, missing-route and application-error requests to the service, including a query string containing a recognizable test-only token. Allow Traefik's buffer to flush. Confirm method, path, status and millisecond duration appear; query tokens, raw headers and full client IPs must be absent in both the UI and the dashboard API response.
3. Filter `2xx`, `4xx`, `5xx`, search a path, pause follow, refresh, and resume. Confirm new rows arrive only while following or after refresh.
4. Deploy a successful revision and then a deliberately failed revision. Open each deployment and confirm the indicated time bounds. Keep the service-traffic caveat in mind when a previous image serves during the failure.
5. Create another service sharing the host with a distinct path. Its traffic must not appear in the first service's drawer. Attempt to request a deployment ID belonging to another service or inaccessible workspace; expect `403` and no file read. An expired session must return `401`.
6. Verify old logs disappear according to retention; rotate the file and confirm new rows are picked up. A missing/unreadable mount must show a safe empty state. Remote-server services must show the unsupported state.
