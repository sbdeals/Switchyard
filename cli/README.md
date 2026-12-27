# switchyard-cli

Sets up and runs [Switchyard](https://github.com/sbdeals/switchyard), a free
dashboard for running apps and databases on your own server. It's built on
[Dokploy](https://dokploy.com).

```bash
npx switchyard-cli up
```

On Linux, use `sudo` for host setup. You need Docker
first, or use the [one-line installer](https://github.com/sbdeals/switchyard#linux-server-or-desktop),
which adds it for you. On Windows and Mac, start Docker Desktop first.

This installs Dokploy and the dashboard. When it's done, the dashboard is at
http://127.0.0.1:3001.

| Command | What it does |
|---|---|
| `switchyard up` | Installs Switchyard, or updates it |
| `switchyard status` | Shows what's running and where |
| `switchyard deploy` | Builds and deploys the folder you're in |
| [`switchyard blueprint`](https://github.com/sbdeals/switchyard/blob/main/docs/blueprints.md) | Previews and provisions a stack from a description, JSON or YAML |
| `switchyard variables` | Lists, sets and removes an app's variables |
| `switchyard logs` | Shows the dashboard's logs, or Dokploy's with `switchyard logs dokploy` |
| `switchyard doctor` | Checks that your computer has what it needs |
| `switchyard join <origin>` | Pairs a machine or resumes its compute membership |
| `switchyard devices list` | Shows your available devices and jobs, or project jobs with a team token |
| `switchyard team list` | Shows team access and audit history |
| `switchyard ai discover` | Finds model servers and available CLI drivers on the dashboard host |
| `switchyard ai load <file.gguf>` | Runs an installed llama-server on this machine's loopback interface |
| `switchyard mcp team --url <origin>` | Serves project job tools over stdio |
| `switchyard codex` or `switchyard claude` | Launches OpenAI Codex or Claude Code here |
| `switchyard mcp serve --read-only` | Inspect the configured account over stdio |
| `switchyard mcp gateway` | Start the loopback gateway for [scoped grants](https://github.com/sbdeals/Switchyard/blob/main/mcp/README.md#share-one-project) |
| `switchyard mcp --client codex` | Connect Codex with full account access. Also accepts `claude` or `cursor` |
| `switchyard backup schedules` or `switchyard dr rotations` | Lists scheduled backups or managed key rotation stages |
| `switchyard backup pitr --dry-run < manifest.json` | Checks a restore manifest without restoring data |

For `backup` and its alias `dr`, set `SWITCHYARD_DASHBOARD_URL` to your trusted
public HTTPS dashboard origin. Supply the sealed `switchyard_session` value
through `SWITCHYARD_SESSION_COOKIE` in the environment of that command only.
Keep the cookie out of command arguments, shell history and manifest files.

## Connect a computer

In **Devices**, generate a pairing code. On the trusted Linux, macOS or
Windows machine, run the following command with your dashboard origin.

```sh
switchyard join https://dashboard.example --name "Studio"
```

Enter the one-time code at the masked prompt or supply it on standard input.
Compare the fingerprint with the one in **Devices** before approving the
machine. Choose the projects, roles and optional expiry. Keep the command
running. Press Ctrl+C to leave, then run the same command to rejoin. The
private enrollment file lives under `devices/` beside your Switchyard config.
Revoke a lost machine in **Devices**. Use `--pair` to replace an enrollment.
Use HTTPS remotely. HTTP is accepted only on loopback.

Joining shares health, capacity, IP and the names of enabled models. It
grants no dashboard access. Add only the capabilities you want on each run.

- `--ollama http://127.0.0.1:11434` or `--openai http://127.0.0.1:1234/v1`
  shares local models. Work runs on the machine that joined. Only send
  prompts to machines you trust.
- `--allow-apps` hosts portable HTTP apps with a local Linux Docker engine
  using cgroup v2. It can pull only `nginx:alpine`, `traefik/whoami:v1.11.0`
  and the `busybox:1.37` relay. To trust another Docker Hub image, pull it
  locally first and add `--allow-image studio/web:1` to the join command.
  Repeat the flag for each exact tag or digest. The worker pins the local
  image ID at startup. Monitor Docker disk space. Previews use a read-only filesystem,
  isolated networking and private storage at `/data`. Keep files and embedded
  databases there (32 MiB total, 16 MiB compressed). The dashboard saves a
  checkpoint before forwarding each reply and keeps the same signed-in link
  when an app moves. See [storage and recovery](../docs/devices.md#move-an-app-and-keep-its-address).
  Use `--direct-apps` for a stateless worker-local preview. `--lan` exposes
  that HTTP preview without
  authentication on a private IPv4 interface. Use it only on trusted networks.
  The root path must return a 2xx HTTP response. Probes never follow redirects.
- `--slots 2` allows two simultaneous jobs. The default is one.

## Manage devices and AI

For dashboard management, supply the raw `switchyard_session` cookie value
privately through `SWITCHYARD_SESSION_COOKIE` for that command. Use a
workspace owner or admin session. Specify the trusted origin with `--url`
or `SWITCHYARD_DASHBOARD_URL`. If both are set they must agree. Replace
the examples' IDs and origin.

```sh
switchyard devices --url https://dashboard.example list
switchyard devices --url https://dashboard.example approve DEVICE_ID --projects PROJECT_ID --roles host,pool --ttl-hours 8
switchyard devices --url https://dashboard.example run-app nginx:alpine --project PROJECT_ID --port 80 --portable
switchyard devices --url https://dashboard.example request JOB_ID /
switchyard devices --url https://dashboard.example move JOB_ID --device OTHER_DEVICE_ID
switchyard devices --url https://dashboard.example drain DEVICE_ID
switchyard ai --url https://dashboard.example discover --project PROJECT_ID
switchyard ai --url https://dashboard.example use MODEL_ID --project PROJECT_ID
```

Use `--portable` to require storage and a stable link. Omit `--device` on
`devices move` to move a pooled app within its pool. Send text writes with
`devices request JOB_ID /path --method POST --data-stdin --content-type text/plain`.
Check app state before repeating an interrupted request. Detached work rechecks
project authorization automatically on standard installs. If a verification
outage exceeds 24 hours, use `devices resume JOB_ID` after restoring access.
Stopping a portable app with `devices cancel JOB_ID` removes its saved data.

`devices configure` replaces roles and projects, preserving expiry unless
you supply `--ttl-hours` or `--permanent`. Use `devices revoke` to end access.
Use `ai connect --help` for custom endpoints. Pass keys only with
`--key-stdin` through a private pipe. Model tests can consume provider credits.

For a person or agent, issue a separate team token under **Devices** or with
`switchyard team --url https://dashboard.example invite --name Sam --project PROJECT_ID`. Protect the one-time
output. Supply it as `SWITCHYARD_TEAM_TOKEN` to `devices` or
`mcp team` on a separate account. Viewers can read project jobs. Operators
can also run, move, request, resume and cancel pool work. A team token disables admin access for
these dashboard commands. See the [MCP guide](https://github.com/sbdeals/Switchyard/blob/main/mcp/README.md#dashboard-jobs-and-ai)
for agent setup.

These work after `npm install -g switchyard-cli`. Without installing, put `npx
switchyard-cli` where it says `switchyard`. For [MCP](https://github.com/sbdeals/switchyard/blob/main/mcp/README.md),
keep `switchyard` on the agent's PATH and configure it as your own user.

[All commands](https://github.com/sbdeals/switchyard/blob/main/docs/cli.md) ·
[Source](https://github.com/sbdeals/switchyard) · MIT licence

This package is `switchyard-cli`. The one called `switchyard` on npm is
something else.
