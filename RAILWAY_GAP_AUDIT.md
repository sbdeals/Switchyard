# Railway Changelog Audit & Switchyard 1.0 Gap Matrix

**Audit Date:** 2026-12-26
**Baseline:** Switchyard 1.0 Unified (`codex/switchyard-1.0-unified`, commit `c2f1593`, PR #220)
**Source:** Live audit of `https://railway.com/changelog` (through Changelog #0322, 2026-12-25 "2026 in review", #0321 "Railway Express", #0320 "Railway Websites & RailQL", plus 2025–2026 core platform releases).

## Guiding DX Principle (Non-Negotiable)
**Keep Switchyard's DX uncluttered.** Do NOT add new top-level navigation items, sidebar bloat, or noisy chrome. Every Railway-parity capability must be surfaced through progressive disclosure:
- Global `Cmd+K` / `Ctrl+K` Command Palette
- Inline drawers, tabs, popovers, and subtle toolbar controls inside existing surfaces (`Workspace`, `ServiceDrawer`, `DeploymentDrawer`, `ProjectLogs`, `ProjectSettings`, `ActivityPanel`)
- Matching CLI & MCP ergonomics where appropriate

---

## Feature Parity & Gap Matrix

| # | Railway Shipped Feature (Changelog) | Switchyard 1.0 (`c2f1593`) | Priority | Target Uncluttered Implementation |
|---|---|---|---|---|
| 1 | **Global Command Palette (`Cmd+K`)** | Missing globally (`?` help modal only; `Cmd+K` only in `DataTab.tsx`) | **P0** | Global `CommandPalette` (`Cmd+K` / `Ctrl+K`) to jump to projects/services/tabs, switch envs, trigger deploy/restart/logs, open Replay/Workbench/Publisher/Ops/Backups/Stacks, toggle theme, and filter favorite projects. Zero sidebar chrome. |
| 2 | **RailQL Structured Log Explorer** (Dec 4 & Dec 10, 2026) | Partial (level dropdown + plain substring search in `ProjectLogs.tsx` / `log-explorer.ts`) | **P0** | Structured query parser & evaluator in `log-explorer.ts` supporting `@level:error`, `@service:api`, `status:>=500`, `-exclude`, `"quoted phrase"`, `/regex/`, plus clickable syntax hints and quick saved filter chips inside existing `ProjectLogs.tsx` & `LogsTab.tsx`. |
| 3 | **One-Click Deployment Rollbacks** (Core Railway DX) | Partial (only in Site Publisher; standard app `DeploymentDrawer.tsx` lacks rollback) | **P0** | Add safe one-click rollback/redeploy-snapshot action inside `DeploymentDrawer.tsx` & deployment history list, showing image/commit delta and confirmation before invoking rollback API route. |
| 4 | **Config-as-Code / IaC `switchyard.toml` & `railway.toml` Export, Diff & Apply** (Oct 16, 2026 Guided IaC Migration) | Partial (`ConfigAsCodePanel.tsx` is read-only public GitHub preview only) | **P0** | Bidirectional TOML/JSON support in `config-as-code.ts` + `ConfigAsCodePanel.tsx`: export live service settings to `switchyard.toml` / `railway.toml`, paste/import local config, visual diff against current settings, and one-click apply of supported build/deploy/healthcheck/watch fields + CLI `switchyard config` parity. |
| 5 | **Variable References (`${{Service.VAR}}`) Autocomplete & Validation** (Core DX + Sep 4, 2026) | Partial (SharedVariablesPanel + `stack-variables.ts` exist, but `VariablesTab.tsx` has no `${{` autocomplete or broken-ref diagnostics) | **P0** | Inline `${{` autocomplete popover in `VariablesTab.tsx` suggesting shared project/env vars and sibling service exports, broken-reference warning badges, and resolved-value preview (masked for secrets). |
| 6 | **Ephemeral / Forked Preview Environments (Railway Express VPE)** (Dec 18, 2026) | Partial (`DuplicateEnvironmentForm.tsx` duplicates whole env; no selective-service fork, PR/branch tag, or TTL teardown) | **P1** | Upgrade `DuplicateEnvironmentForm.tsx` & `/api/environments/duplicate` with a "Fork Preview (VPE)" mode: pick subset of services, attach branch/PR label & optional TTL expiry metadata, and one-click cleanup from existing environment selector. |
| 7 | **Continuous Health Checks (Liveness Probes)** (Dec 10, 2026) | Partial (deploy-time health check only; no continuous probe config or live probe status pill) | **P1** | Per-service continuous health check config (path, interval, timeout, failure threshold, auto-restart/alert policy) inside existing Service Settings tab + API probe runner/status badge + Ops Center visibility. |
| 8 | **Project-Scoped Feature Flags** (2026 in Review / Express Dec 18, 2026) | Missing | **P1** | Lightweight project/environment-scoped Feature Flags (boolean kill switch, percentage rollout, env overrides, evaluation API endpoint + `SWITCHYARD_FLAGS` export) tucked cleanly inside `ProjectSettings.tsx` (no new top-level nav tab!) + CLI/MCP support. |
| 9 | **Outbound Project Webhooks with Custom Headers & Event Triggers** (Oct 1 & Nov 26, 2026) | Partial (inbound workflow webhooks exist; no outbound project webhooks with custom headers & HMAC) | **P1** | Outbound project webhooks (deploy succeeded/failed, rollback, health check alert, preview env created) with custom HTTP headers, HMAC-SHA256 signing, and test ping inside `ProjectSettings.tsx`. |
| 10 | **Activity Feed Multi-Facet Filters & Favorite Projects** (Aug 28 & Oct 16, 2026) | Partial (`ActivityPanel.tsx` has basic list; no project pinning/favorites) | **P1** | Add search, status, service, and event-type filter pills inside `ActivityPanel.tsx`, plus one-click Favorite/Pin star on projects in `ProjectsPanel.tsx` (sorted first & surfaced in `Cmd+K`). |
| 11 | **Service Cron Schedules** (Oct 16, 2026) | Partial (Workflows & Backups have cron; individual services do not) | **P2** | Clean inline cron schedule field with plain-English description and next-3-run preview inside Service Deploy/Settings tab (with `switchyard.toml` / `railway.toml` `cronSchedule` parity). |

---

## Intentionally Skipped (Cloud-Hosted / Non-Self-Hosted)
These Railway 2025–2026 launches are proprietary cloud-provider features that do not belong in a self-hosted MIT platform (and will be documented clearly in `docs/RAILWAY_PARITY.md`):
- **$5 monthly Free plan credits & Linked Claude Platform billing** (Railway SaaS billing)
- **Railway Metal / Global CDN / Edge DDoS / Domain Registrar** (proprietary cloud edge network; Switchyard covers static sites & domains via Publisher + Traefik/Cloudflared)
- **Native iOS & Android mobile apps** (Switchyard provides responsive mobile web navigation)
- **Enterprise SCIM IdP provisioning & Workspace Billing Access Groups** (cloud enterprise SaaS)
- **Managed multi-region HA Postgres/MySQL/Redis/MongoDB clusters** (self-hosted users run Compose/Stacks + Switchyard DR Backups & PITR)
