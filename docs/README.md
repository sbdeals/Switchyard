# Documentation

**Switchyard** is an open-source, Railway-style PaaS built on [Dokploy](https://dokploy.com). These guides cover the dashboard, the `switchyard-cli` installer, the launch tooling and the MCP server in `sbdeals/switchyard`.

| Doc | Read it when you want to… |
|---|---|
| [CLI reference](cli.md) | Use the one-command installer (`npx switchyard-cli up` / `install.sh`): commands, flags, the config file, security notes, migrations |
| [Getting started](getting-started.md) | Install and run the stack — the fast path on any platform, or manually (Linux `make up`, Windows 11 Docker Desktop) — and connect the dashboard |
| [Dashboard guide](dashboard-guide.md) | Start in Simple or Pro, find tools with Cmd+K or Ctrl+K and trace a service's connections |
| [Devices and AI](devices.md) | Connect models, pair computers, move previews, share work and revoke a teammate |
| [AI model nodes](ai-nodes.md) | Compare hardware and privacy goals, connect a model and check discovery and latency |
| [Blueprints](blueprints.md) | Describe, preview and deploy a stack from the dashboard, CLI or MCP |
| [MCP server](../mcp/README.md) | Connect OpenAI Codex, Claude Code or Cursor to Dokploy |
| [Agent](../dashboard/AGENT_RUNTIME.md) | Use 57 tools in chat or directly, set approvals, configure integrations and draft automations |
| [Wire Bus](../dashboard/README.md#wire-bus-and-compute-routing) | Inspect message history, privacy rules and failed deliveries |
| [Platform guide](PLATFORM.md) | Build workflows, plan team access to project sites, publish releases and manage health, backups and stacks |
| [Backup storage](BACKUP_STORAGE.md) | Compare Everything and Data only, configure exporters and verify a backup |
| [Application kits](../kits/README.md) | Run the document tracker or home automation bridge |
| [Switchyard Replay](astra-creation.md) | Investigate an incident on the service map and rehearse an outage in the example shop |
| [Undeployed changes](pending-changes.md) | See what the "changes not deployed" bar counts, and when it clears |
| [How an app is built](builder-detection.md) | Know when Switchyard uses a Dockerfile, and how to choose another way to build |
| [HTTP logs](network-logs.md) | See what is recorded about the visits to your apps, for how long, and how to switch it off |
| [Architecture](architecture.md) | Understand how Switchyard works: the BFF over the Dokploy API, Server Actions, live logs and metrics, canvas edge inference |
| [Launch tooling](launch-tooling.md) | Use or modify the `make` targets and `scripts/` that install and manage the Dokploy stack on a Linux host |
| [Troubleshooting](troubleshooting.md) | Fix a specific failure — port conflicts, Swarm mount rejections, crash loops, Windows quirks |
| [Licensing notes](licensing-notes.md) | Understand how Switchyard relates to Dokploy's dual license (Apache 2.0 + DSAL), and what to re-check on Dokploy upgrades |

## Quick orientation

```
browser ──> Switchyard (Next.js BFF, :3001) ──> Dokploy API (:3000)
                       └──────────────────────> Docker Engine API (logs/metrics)
```

- **Switchyard** lives in [`dashboard/`](../dashboard/) — see its [README](../dashboard/README.md) for the code-level layout.
- The **launch scripts** live in [`scripts/`](../scripts/) and are driven by the root [`Makefile`](../Makefile).
- See [Simple mode](images/dx-simple-mode.png), [service connections](images/dx-overview-wire-diagram.png), [Add AI Node](images/dx-add-ai-node-progressive.png) and the [Local AI planner](images/dx-local-ai-prosumer.png). The Replay screenshot shows the built-in example.

> **Security note:** You sign in to Switchyard with your Dokploy account, but a login is not encryption: the dashboard speaks plain HTTP. Keep it on localhost (the default), or put an HTTPS proxy in front of it before exposing it.
