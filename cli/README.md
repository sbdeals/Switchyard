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
| `switchyard rollback <deployment-id>` | Restores a previous successful deployment's retained image after confirmation |
| `switchyard config export [--format toml\|json]` | Prints a service's portable build and deployment settings |
| `switchyard config diff [file]` | Compares a Switchyard or Railway config file with the live service |
| [`switchyard blueprint`](https://github.com/sbdeals/switchyard/blob/main/docs/blueprints.md) | Previews and provisions a stack from a description, JSON or YAML |
| `switchyard variables` | Lists, sets and removes an app's variables |
| `switchyard logs` | Shows the dashboard's logs, or Dokploy's with `switchyard logs dokploy` |
| `switchyard doctor` | Checks that your computer has what it needs |
| `switchyard codex` or `switchyard claude` | Launches OpenAI Codex or Claude Code here |
| `switchyard mcp --client codex` | Connects Codex to the bundled MCP server. Also accepts `claude` or `cursor` |
| `switchyard backup schedules` or `switchyard dr rotations` | Lists scheduled backups or managed key rotation stages |
| `switchyard backup pitr --dry-run < manifest.json` | Checks a restore manifest without restoring data |

For service settings and rollback, use `switchyard link` or pass
`--service <name-or-id>`. Review exported command text for credentials
before committing a config file. Use `--yes` for noninteractive rollback.

For `backup` and its alias `dr`, set `SWITCHYARD_DASHBOARD_URL` to your trusted
public HTTPS dashboard origin. Supply the sealed `switchyard_session` value
through `SWITCHYARD_SESSION_COOKIE` in the environment of that command only.
Keep the cookie out of command arguments, shell history and manifest files.

These work after `npm install -g switchyard-cli`. Without installing, put `npx
switchyard-cli` where it says `switchyard`. For [MCP](https://github.com/sbdeals/switchyard/blob/main/mcp/README.md),
keep `switchyard` on the agent's PATH and configure it as your own user.

[All commands](https://github.com/sbdeals/switchyard/blob/main/docs/cli.md) ·
[Source](https://github.com/sbdeals/switchyard) · MIT licence

This package is `switchyard-cli`. The one called `switchyard` on npm is
something else.
