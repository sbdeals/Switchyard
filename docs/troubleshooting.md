# Troubleshooting

Symptom → cause → fix reference for the Dokploy stack and the Switchyard
dashboard. Install steps live in [getting-started.md](getting-started.md);
background on the launch scripts is in [launch-tooling.md](launch-tooling.md)
and on the dashboard in [architecture.md](architecture.md).

The commands on this page are written as `switchyard …`. That works after
`npm install -g switchyard-cli`. Without installing it, put
`npx switchyard-cli@latest` where it says `switchyard`. On Linux, put
`sudo` in front.

## Contents

1. [Swarm rejects the Dokploy task: bind source path does not exist](#swarm-rejects-the-dokploy-task-bind-source-path-does-not-exist) *(Docker Desktop)*
2. [Ports 80, 443, 3000 or 3001 are already in use](#ports-80-443-3000-or-3001-are-already-in-use)
3. [`up` refuses: Dokploy's data from an earlier install](#up-refuses-dokploys-data-from-an-earlier-install)
4. [A new install says "This Dokploy already has an admin"](#a-new-install-says-this-dokploy-already-has-an-admin)
5. [Traefik crash-loops: traefik.yml is a directory](#traefik-crash-loops-traefikyml-is-a-directory) *(Linux)*
6. [Service names resolve but connections hang (no IPVS)](#service-names-resolve-but-connections-hang-no-ipvs) *(some Linux hosts)*
7. [Docker Hub pull rate limit](#docker-hub-pull-rate-limit)
8. [Switchyard says "Can't reach Dokploy"](#switchyard-says-cant-reach-dokploy)
9. [Logs and Metrics tabs are empty on Windows](#logs-and-metrics-tabs-are-empty-on-windows)
10. [switchyard up can't pull the dashboard image](#switchyard-up-cant-pull-the-dashboard-image)
11. [Dashboard container can't talk to Dokploy (deep health check fails)](#dashboard-container-cant-talk-to-dokploy-deep-health-check-fails)
12. [make is not found on Windows](#make-is-not-found-on-windows)
13. [Auto URLs still contain the previous server IP](#auto-urls-still-contain-the-previous-server-ip)
14. [App links don't open on a server behind a router](#app-links-dont-open-on-a-server-behind-a-router) *(Linux)*
15. [Still stuck](#still-stuck)

## Swarm rejects the Dokploy task: bind source path does not exist

**Symptom.** On Docker Desktop, the `dokploy` service never starts.
`docker service ps dokploy --no-trunc` shows every task *Rejected* with:

```text
invalid mount config for type "bind": bind source path does not exist: /etc/dokploy
```

**Cause.** The service bind-mounts `/etc/dokploy`, and Swarm — unlike
`docker run` — never creates a missing bind source. The path has to exist
inside Docker Desktop's Linux VM (not on your Windows drive), and nothing
creates it for you there; on a Linux server the installer takes care of it.

**Fix.** Create the directory inside the VM with a throwaway container — the
`-v` flag auto-creates the path — then watch Swarm retry:

```powershell
docker run --rm -v /etc/dokploy:/mnt/dokploy alpine sh -c "chmod 777 /mnt/dokploy"
docker service ps dokploy
```

Swarm keeps rescheduling rejected tasks, so the service normally recovers on
its own within a minute. If it doesn't:

```powershell
docker service update --force dokploy
```

## Ports 80, 443, 3000 or 3001 are already in use

**Symptom.** The Linux installer aborts complaining that a port is in use; or
`docker service create` / Traefik fails to publish a port; or the Switchyard
dev server can't bind 3001.

Who wants what: **3000** Dokploy UI/API, **80/443** Traefik, **3001**
Switchyard dev server.

**Cause.** On dev machines, other stacks commonly squat these ports.

**Fix.** First find the owner.

Linux:

```bash
sudo ss -ltnp | grep -E ':(80|443|3000|3001)\b'
```

Windows:

```powershell
Get-NetTCPConnection -State Listen -LocalPort 80, 443, 3000, 3001, 3300 -ErrorAction SilentlyContinue
Get-Process -Id (Get-NetTCPConnection -State Listen -LocalPort 3000).OwningProcess
```

Then either stop the squatter, or move this stack around it:

- **On Linux**, a new install needs ports 80, 443 and 3000 for a moment, because
  Dokploy's installer stops if one is taken. Stop the other program, run
  `switchyard up` with `--dokploy-port 3300` (if it uses 3000) or
  `--skip-traefik` (if it uses 80 or 443; your apps' links won't work), and
  start it again. `--dokploy-port` also moves a Dokploy that's already running.

- **On Windows and macOS, republish Dokploy on another port** (example: move the
  ingress mapping from 3300 to 3301):

  ```powershell
  docker service update --publish-rm "published=3300,target=3000" --publish-add "published=3301,target=3000" dokploy
  ```

- **Run Switchyard on another port:**

  ```bash
  npx next dev -p 3002
  ```

- **Point Switchyard at the new Dokploy port:** update `DOKPLOY_URL` in
  `dashboard/.env.local` and restart the dev server.

## `up` refuses: Dokploy's data from an earlier install

**Symptom.** After a tear-down/re-install cycle, `make up` or `switchyard up`
on Linux refuses with:

```text
Found Dokploy's data from an earlier install (the dokploy-postgres volume).
```

**Cause.** The upstream installer runs `docker swarm leave --force`, which
removes the Swarm service of every app and database Dokploy has deployed, while
Docker *volumes* survive. `scripts/dokploy-up.sh` refuses to do that to you
without asking.

**Fix.** To keep your account, projects, settings and stored data, install over
the old data. Then [deploy every app and database again](cli.md#starting-again-after-down-on-linux):

```bash
switchyard up --force                    # with the CLI
sudo FORCE=1 bash scripts/dokploy-up.sh  # with the scripts
```

If it's interrupted, run the same command again.

This also keeps Dokploy's secret, which is stored in Docker Swarm. If you ran
`docker swarm leave` or moved the data here from another machine, that secret is
gone: enter variables that now look like `enc:v1:...` again. If two-factor
sign-in keeps you out of Dokploy, this switches it off for the owner's account:

```bash
sudo docker exec $(sudo docker ps -qf name=dokploy.1.) node -r dotenv/config dist-server/reset-2fa.mjs
```

On Windows and macOS, `up` only refuses if this secret and the database's
password are gone. `switchyard up --force` then gives the database a new
password and keeps your data. In the desktop app, choose "Keep the old data".
Your apps come back when you deploy them again. The command above works without
`sudo`.

To start fresh, delete Dokploy's data first (this destroys all Dokploy state):

```bash
switchyard down --purge                      # with the CLI, then: switchyard up
sudo bash scripts/dokploy-down.sh --purge    # or: make down PURGE=1, then: make up
```

## A new install says "This Dokploy already has an admin"

**Symptom.** `switchyard up` (or the desktop app) on a machine that never had
Dokploy ends with "registration was rejected" and asks for an existing admin's
email and password.

**Cause.** Since version 0.31.5, Dokploy refuses an admin password without a
capital letter, a small letter, a number and a special character. Switchyard
0.2.0 generated passwords without a special character.

**Fix.** Run a newer Switchyard. It replaces the password, shows you the new one
and finishes the install:

```bash
sudo npx switchyard-cli@latest up    # on Windows and macOS without sudo
```

On Windows, the desktop app does the same once it has updated itself. On a Mac,
download the new version and replace the app.

If a newer Switchyard still says this although you never created an account,
somebody else did. Remove the install with
`sudo npx switchyard-cli@latest down --purge` and set it up again. If the server
can be reached from the internet, set up the whole server again: an admin of
Dokploy controls it completely.

## Traefik crash-loops: traefik.yml is a directory

**Symptom.** `switchyard up` says that your sites can't be reached, because
Traefik isn't running. The `dokploy-traefik` container restart-loops and
`docker logs dokploy-traefik` shows it failing to read its configuration. On
the host, the config "file" turns out to be a directory:

```bash
ls -ld /etc/dokploy/traefik/traefik.yml    # drwxr-xr-x ... (a directory)
```

**Cause.** The Traefik container was created — bind-mounting
`/etc/dokploy/traefik/traefik.yml` — before the Dokploy app had written that
file. For plain containers Docker auto-creates a missing bind source *as a
directory*, so the config path became an empty directory Traefik can never
read, and the app can no longer write the real file in its place.

**Fix.** Remove the bogus directory so the app can write the real file, then
restart Traefik:

```bash
sudo rm -rf /etc/dokploy/traefik/traefik.yml
docker restart dokploy-traefik
```

If the file does not reappear, force-restart the Dokploy app so it rewrites
its Traefik config, then restart Traefik again:

```bash
docker service update --force dokploy
docker restart dokploy-traefik
```

`scripts/dokploy-up.sh` also removes the bogus directory automatically before
any fresh install.

## Service names resolve but connections hang (no IPVS)

**Symptom.** Swarm services can resolve each other's names (DNS returns an
IP) but TCP connections to those names hang or time out — for example Dokploy
can't reach `dokploy-postgres` even though both services run. Seen on
minimal or sandboxed kernels.

**Check** whether the kernel has IPVS (`make doctor` prints the same):

```bash
zcat /proc/config.gz | grep CONFIG_IP_VS
```

`# CONFIG_IP_VS is not set` means this entry applies.

**Cause.** Swarm's default endpoint mode gives every service a virtual IP
that is load-balanced by IPVS. Without IPVS in the kernel, the VIP routes
nothing: DNS works, packets go nowhere.

**Fix.** Run every service that others dial by name with
`--endpoint-mode dnsrr`, which resolves service names straight to task IPs
and bypasses IPVS. The repo's scripts already force this for the whole
Dokploy stack by running the installer with `container=lxc` (the upstream
installer's Proxmox-LXC code path uses dnsrr). Apply it to services you add
yourself:

```bash
docker service create --endpoint-mode dnsrr --network dokploy-network <image> ...
```

Docker Desktop is unaffected — its Linux VM kernel (WSL2 on Windows, LinuxKit
on macOS) ships IPVS, so the default VIP mode works there (verified on
Windows; assumed on macOS).

## Docker Hub pull rate limit

**Symptom.** Image pulls fail — during install or when tasks start — with:

```text
toomanyrequests: You have reached your pull rate limit.
```

**Cause.** Docker Hub meters anonymous pulls per source IP. On shared egress
IPs (cloud sandboxes, CI runners, corporate NAT) the quota is often already
exhausted by other tenants.

**Fix.** Pull through Google's mirror. On Linux hosts `make up` configures it
automatically (`scripts/lib.sh`, `ensure_registry_mirror`). To do it by hand,
merge this into `/etc/docker/daemon.json` and restart the daemon:

```json
{
  "registry-mirrors": ["https://mirror.gcr.io"]
}
```

On Docker Desktop: Settings → Docker Engine, add the same key to the JSON,
then Apply & restart.

## Switchyard says "Can't reach Dokploy"

**Symptom.** Instead of the workspace, http://localhost:3001 shows a card titled
**"Can't reach Dokploy"**. The error itself is under **Show details**.

**Cause.** Switchyard's server side could not connect to the Dokploy API at its
`DOKPLOY_URL` (from `dashboard/.env.local` in dev mode, or the container env set
by the CLI): Dokploy is down, or the address or port is wrong. If Dokploy answers
but something else fails, the card says "Something went wrong" instead.

**Fix.** For the CLI-managed container, see
[Dashboard container can't talk to Dokploy](#dashboard-container-cant-talk-to-dokploy-deep-health-check-fails).
For dev mode, this checklist:

1. **Is Dokploy up?** `make status` (Linux) or `docker service ls` — the
   `dokploy` service must be `1/1`, and its URL must answer in a browser.
2. **Is `DOKPLOY_URL` right?** Default `http://localhost:3000`; if you
   published Dokploy on another port (e.g. 3300 on the Windows path), it must
   say so — host *and* port.
3. **Do the credentials match an existing admin?** `DOKPLOY_EMAIL` /
   `DOKPLOY_PASSWORD` must be the account created at `/register`. Confirm by
   signing into the Dokploy UI manually with the same values.
4. **Restart the dev server** after any `.env.local` change.

## Logs and Metrics tabs are empty on Windows

**Symptom.** In Switchyard on Windows, a service's **Logs** and **Metrics**
tabs never show data, while everything else works.

**Cause.** Switchyard streams logs and stats straight from the Docker Engine
API. The socket path defaults to `/var/run/docker.sock`
(`dashboard/src/lib/docker.ts`), which only exists on Unix hosts — on Windows,
Docker Desktop's engine listens on a named pipe instead.

**Fix.** Add the named pipe to `dashboard/.env.local` and restart the dev
server:

```ini
DOCKER_SOCKET=//./pipe/docker_engine
```

## switchyard up can't pull the dashboard image

**Symptom.** `switchyard up` fails at the container step with
`Could not pull ghcr.io/sbdeals/switchyard:<tag> and no local copy exists`.

**Cause.** Either no release with that tag has been published to GHCR yet
(the CLI defaults its image tag to its own version), or the host can't reach
ghcr.io.

**Fix.** Point at a published tag, or build the image locally from a repo
checkout:

```bash
switchyard up --tag latest
# or:
docker build -t ghcr.io/sbdeals/switchyard:dev dashboard/
switchyard config set imageTag dev
```

The dashboard then stays on that image, also after an update. To get the CLI's
version again: `switchyard config set imageTag ""`.

## Dashboard container can't talk to Dokploy (deep health check fails)

**Symptom.** `switchyard up` reports the dashboard running but failing the
`/api/health?deep=1` probe.

**Cause & fix, by message:**

- **Dokploy doesn't let the dashboard in** (`sign-in failed`, 401/403): the
  stored password is right, because `switchyard up` has just signed in with it. A
  new Dokploy may still be creating the account: wait two minutes, then run
  `switchyard up` again. Otherwise, check that the account is an admin in Dokploy.

- **Dokploy is busy or had an error** (`(429)`, `(500)`, `(502)`): it allows
  three sign-ins in ten seconds, for everybody together. Wait a minute, then run
  `switchyard up` again. If it stays, check `docker service logs dokploy`.

- **Network** (timeouts, DNS errors): the container reaches Dokploy at
  `http://dokploy:3000` over `dokploy-network` by default. If service DNS
  doesn't resolve in your setup, go through the host instead:

  ```bash
  switchyard config set dokployUrlInContainer http://host.docker.internal:<dokploy-port>
  ```

  On a Linux host without `host.docker.internal`, use the host's LAN or
  advertise IP.

## make is not found on Windows

**Symptom.** In PowerShell, `make up` fails because `make` is not recognized
as a command; running the scripts with Git Bash fails too (they require root
and try to manage `dockerd` directly).

**Cause.** The repo's native path targets a Linux host. Stock Windows has no
`make.exe`, and the bash scripts assume root plus direct control of the
Docker daemon. Running them natively on Windows is not supported.

**Fix.** Either of:

- Follow
  [Path B in getting started](getting-started.md#path-b-windows-11-with-docker-desktop) —
  plain `docker` commands against Docker Desktop, no `make` or bash needed.
- Run the Linux path unchanged inside a WSL2 distro.

## Auto URLs still contain the previous server IP

**Symptom.** After a cloud VM restarts, generated sslip.io or traefik.me URLs
still embed its previous public IP and cannot be reached from outside.

**Fix.** Run `switchyard up --headless --no-claude` on the host to refresh
the detected IP and dashboard environment. Open **Overview** or **Networking**
and review **Server IP changed (old → new)**, then click **Update N auto URLs**.
This updates matching generated hostnames and Dokploy's saved server IP;
custom domains and their DNS records require your usual DNS update.
The repair preserves each domain's HTTPS, certificate, port, and path settings.
Application routing applies immediately; redeploy any Compose stacks listed
after the repair so their routing labels use the new hostnames.

If the detected address is intentionally overridden, set the new address with
`switchyard config set hostIp <IPv4>`, or resume detection with
`switchyard config set hostIpSource auto` followed by `switchyard up`.
Use a static public IP or the [boot-time systemd example](cli.md#ephemeral-ip-hosts)
to handle future restarts. URLs and external bookmarks change when their
embedded IP changes; check the new URLs from a machine outside the host.

To verify on a Dokploy host after its public IP changes:

1. Run `switchyard up`, then `switchyard config get hostIp`; confirm the result
   is the new public IPv4. Run `up` again and confirm the dashboard container
   is already up to date.
2. Sign in and open an application's Overview or Networking tab. Confirm the
   warning shows the old embedded IP, new host IP, and expected URL count.
3. Click **Update N auto URLs**. Confirm custom domains, HTTPS/certificates,
   ports, paths, and remote-server domains retain their settings. If an update
   fails after saving a hostname, use **Retry updating auto URLs** to finish
   applying routing. Redeploy any listed Compose stacks.
4. Open each new URL from outside the host and check its configured path and
   TLS. Generate another URL and confirm it embeds the new IP; also check
   Dokploy's server IP setting. Recheck the notice: no stale URLs should remain.

## App links don't open on a server behind a router

**Symptom.** The server is at home or in an office. The links of its apps
contain the router's public address, and they don't open.

**Fix.** Forward ports 80 and 443 in the router to this server. If the links
should only work in your own network, set the server's private address in Dokploy
instead: on the **Web Server** page, choose **Server → Update Server IP**. If
`switchyard config get hostIp` shows the public address, also run
`switchyard config set hostIp <private address>`. New apps then get links with
the private address. Existing links stay as they are.

## Still stuck

Ask Docker what actually happened. Task-level failures (mount rejections,
pull errors, scheduling) show up here, with full messages:

```bash
docker service ps dokploy --no-trunc
```

Application output:

```bash
docker service logs dokploy
docker service logs dokploy-postgres
docker logs dokploy-traefik     # Traefik is a plain container, not a service
```

Substitute any service name; the same commands work verbatim in PowerShell on
Docker Desktop. For the reasoning behind each workaround the launch scripts
apply, see [launch-tooling.md](launch-tooling.md); for how the dashboard talks
to Dokploy and Docker, see [architecture.md](architecture.md).
