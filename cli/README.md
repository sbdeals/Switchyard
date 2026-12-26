# switchyard-cli

Sets up and runs [Switchyard](https://github.com/sbdeals/switchyard), a free
dashboard for running apps and databases on your own server. It's built on
[Dokploy](https://dokploy.com).

```bash
npx switchyard-cli up
```

On Linux, put `sudo` in front of installation commands. You need Docker
first, or use the [one-line installer](https://github.com/sbdeals/switchyard#linux-server-or-desktop),
which adds it for you. On Windows and Mac, start Docker Desktop first.

This installs Dokploy and the dashboard. When it's done, the dashboard is at
http://127.0.0.1:3001.

| Command | What it does |
|---|---|
| `switchyard up` | Installs Switchyard, or updates it |
| `switchyard fleet validate --sample hybrid` | Checks a sample tailnet and tunnel policy offline |
| `switchyard migrate import --sample render` | Maps a sample Render blueprint offline |
| `switchyard status` | Shows what's running and where |
| `switchyard deploy` | Builds and deploys the folder you're in |
| `switchyard variables` | Lists, sets and removes an app's variables |
| `switchyard logs` | Shows the dashboard's logs, or Dokploy's with `switchyard logs dokploy` |
| `switchyard doctor` | Checks that your computer has what it needs |

These work after `npm install -g switchyard-cli`. Without installing, put `npx
switchyard-cli` where it says `switchyard`.

[Fleet and migration guide](https://github.com/sbdeals/switchyard/blob/main/docs/fleet-migrations.md) ·
[All commands](https://github.com/sbdeals/switchyard/blob/main/docs/cli.md) ·
[Source](https://github.com/sbdeals/switchyard) · MIT licence

This package is `switchyard-cli`. The one called `switchyard` on npm is
something else.
