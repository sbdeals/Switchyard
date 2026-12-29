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
| `switchyard codex` or `switchyard claude` | Launches OpenAI Codex or Claude Code here |
| `switchyard mcp agent` | Use a key from Agent → Settings → Other assistants over stdio |
| `switchyard mcp serve --read-only` | Inspect the configured account over stdio |
| `switchyard mcp gateway` | Start the loopback gateway for [scoped grants](https://github.com/sbdeals/Switchyard/blob/main/mcp/README.md#share-one-project) |
| `switchyard mcp --client codex` | Connect Codex with full account access. Also accepts `claude` or `cursor` |
| `switchyard backup schedules` or `switchyard dr rotations` | Lists scheduled backups or managed key rotation stages |
| `switchyard backup pitr --dry-run < manifest.json` | Checks a restore manifest without restoring data |

For `backup` and its alias `dr`, set `SWITCHYARD_DASHBOARD_URL` to your trusted
public HTTPS dashboard origin. Supply the sealed `switchyard_session` value
through `SWITCHYARD_SESSION_COOKIE` in the environment of that command only.
Keep the cookie out of command arguments, shell history and manifest files.

These work after `npm install -g switchyard-cli`. Without installing, put `npx
switchyard-cli` where it says `switchyard`. For [MCP](https://github.com/sbdeals/switchyard/blob/main/mcp/README.md),
keep `switchyard` on the agent's PATH and configure it as your own user.

For dashboard [Agent tools](https://github.com/sbdeals/switchyard/blob/main/mcp/agent/README.md),
set the client's command to `switchyard` and its arguments to `["mcp", "agent"]`.
Supply `SWITCHYARD_KEY` through a private environment variable and set
`SWITCHYARD_URL` to the dashboard origin (default `http://localhost:3001`).
Use HTTPS for remote dashboards. The dashboard enforces project and tool
permissions for each key. This command never loads owner credentials.

[All commands](https://github.com/sbdeals/switchyard/blob/main/docs/cli.md) ·
[Source](https://github.com/sbdeals/switchyard) · MIT licence

This package is `switchyard-cli`. The one called `switchyard` on npm is
something else.
