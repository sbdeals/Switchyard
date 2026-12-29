# macOS verification checklist

The [server-test workflow](../.github/workflows/server-test.yml) schedules
Mac checks daily and accepts manual runs. Pull requests alone skip the Mac
job. Dispatch with `mac_only=true` to run only `macos-latest`, or `intel_mac_only=true` for
just the standard Intel job on `macos-15-intel` if Apple silicon runners
are unavailable. The job runs CLI tests, desktop type checks, build and
tests, Next.js loopback checks and Wire Bus tests with the native temporary
directory. It repeats the Wire Bus store suite with `TMPDIR=/tmp`.
Docker startup and the visible Electron window need separate checks.

Run both architectures against the same branch with the GitHub CLI.

```bash
branch=$(git branch --show-current)
gh workflow run server-test.yml --ref "$branch" -f mac_only=true
gh workflow run server-test.yml --ref "$branch" -f intel_mac_only=true
```

## Check this branch

Check Docker Desktop, OrbStack and Colima separately. Use a disposable
Mac or a clean test engine with Docker Swarm support,
Node 22 and npm. Record the macOS version, architecture, commit, engine and
profile. Check that the intended Dokploy and dashboard ports are free.
For Colima, start the desired profile and run `export DOCKER_CONTEXT=colima`
for the default profile. Use the actual context name for a named profile.
See [engine selection](cli.md#install).

Use a separate configuration file for each test engine. Keep this shell
open for the later checks. If OrbStack provides the only Docker CLI,
run `export PATH="$HOME/.orbstack/bin:$PATH"` in this shell for the
manual Docker commands and the smoke script.

```bash
export SWITCHYARD_CONFIG="$(mktemp -d)/config.json"
```

From the repository root, build the CLI and dashboard together. Use a
unique local tag so the CLI can find the local image when the registry
has no matching tag. These shell checks need `docker` on your PATH.

```bash
docker context inspect --format '{{.Name}} {{.Endpoints.docker.Host}}'
npm --prefix cli ci
npm --prefix cli run build
tag="mac-check-$(git rev-parse --short HEAD)"
docker build --build-arg SWITCHYARD_VERSION="$tag" \
  --tag "ghcr.io/sbdeals/switchyard:$tag" dashboard
node cli/dist/cli.js up --tag "$tag" --no-claude
```

1. Complete admin registration at the private prompt. Record the ports
   printed by the CLI. The defaults are 3000 for Dokploy and 3001 for
   Switchyard. Use `--dokploy-port` and `--dashboard-port` if needed.
2. Open `http://127.0.0.1:3001`, sign in and check that the workspace
   and **Talk** load. Verify the configured assistant is available after
   relaunching the app.
3. Run `node cli/dist/cli.js up --no-claude` again. The saved image tag
   and ports should persist and an unchanged dashboard should stay running.
   Check config permissions with `ls -l "$SWITCHYARD_CONFIG"`.
   Expect owner-only access. Keep the contents private.

## Check networking and storage

Use the same Docker context throughout. Substitute the chosen port in the
HTTP checks.

```bash
docker service ls
docker service inspect dokploy --format '{{json .Spec.EndpointSpec.Ports}}'
docker service ps dokploy --no-trunc
docker run --rm --network dokploy-network postgres:16 pg_isready -h dokploy-postgres
curl --max-time 10 -sSI http://localhost:3000/
curl --max-time 10 -sSI http://127.0.0.1:3000/
```

- With Colima, look for `PublishMode` set to `host` on TCP target 3000.
  For an upgrade test, start from a disposable installation with one
  ingress binding. Confirm that `up` preserves its published port. Closed
  ports should stay closed. Multiple bindings need manual review.
- Docker Desktop on Mac, OrbStack and Windows use `ingress`. Check for
  an HTTP response from both loopback addresses. A login redirect counts.
- Dokploy and PostgreSQL should each show one running replica. Check
  `switchyard-metrics` too if enabled. PostgreSQL should accept connections
  by service name. If DNS works but connections hang, check
  [VIP routing](troubleshooting.md#service-names-resolve-but-connections-hang-no-ipvs).
  A rejected task with a missing bind source points to `/etc/dokploy`
  inside the VM.
- Wire Bus should work with the normal macOS temporary directory.
  Only the standard `/var` and `/tmp` links to their matching directories
  under `/private` receive special handling. Keep the checks for symlinks
  below those roots enabled.

## Check local ingress

Deploy a disposable HTTP app. In the dashboard, attach `smoke.localhost`
to the app's internal port. Turn off HTTPS and set the certificate to
**None**. Start [local ingress](cli.md#local-ingress-demo-domain-routing)
and check the app content from the Mac. Substitute the configured HTTP
port if you changed it.

```bash
node cli/dist/cli.js local-ingress up
curl --fail --max-time 10 --resolve smoke.localhost:8080:127.0.0.1 http://smoke.localhost:8080/
```

Confirm the proxy and dashboard use the selected daemon. With a second
engine running, try a missing context for a single command.
`DOCKER_CONTEXT=missing-smoke-context node cli/dist/cli.js up --no-claude`
should report the unavailable engine and leave the other engine alone.

## Check the desktop app

Keep the test Docker engine running. From the repository root, run the
headless check first. Exit code zero means the stack converged and the
auto-login cookie reached the dashboard.

```bash
npm --prefix desktop ci
npm --prefix desktop run smoke
npm --prefix desktop start
```

For the visible run, verify that the window opens the selected view
and the tray can open both dashboards and restart the stack. On a separate
clean test Mac without an engine, check the first-run wizard, Docker
Desktop installation and any macOS approval prompts. Record which steps
needed manual intervention. Report the headless and visible results
separately, along with the exact engine and image tested.
