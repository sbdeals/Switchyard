# Switchyard 1.1.0 · DX Council decision

The council approved the original design on 26 December 2026 against the
Switchyard 1.0 baseline (`c2f1593`) on `codex/uncluttered-dx-prosumer-ai`.
The audit below describes that baseline. The [release checks](#release-checks)
also cover the follow-up changes to Overview and the platform tools.

| Reviewer | Vote | Decision |
| --- | --- | --- |
| Non-Technical Owner Advocate | Yes | Lead with goals and working actions, keep the existing milestones and familiar names searchable. |
| Craft & Motion Designer | Yes | Use five navigation groups, restrained graphite surfaces, short state changes and a static reduced-motion path. |
| Prosumer Local AI Architect | Yes | Share an offline planning schema, distinguish model connections from companion tools and require evidence for privacy claims. |
| Platform Systems & QA Engineer | Yes | Keep all existing routes and permissions, use guarded navigation and test each command destination and policy boundary. |

## Audit

| Surface | Existing friction and decision |
| --- | --- |
| Workspace `/` | There is no permanent sidebar. Six route links, account controls, project selection, creation, four views, project tools and filters compete above the canvas. Keep one platform nav and a shorter workspace toolbar. Leave theme, sign-out, alerts, current project and creation available. |
| Canvas and Grid | The minimap, legend, selection instructions and zoom compete with service nodes. Keep zoom, selection, tidy/undo and health. Move hints and minimap to Pro or an explicit disclosure. Preserve keyboard creation, service context menus, AI wiring, filtering and bulk review. |
| First run | Empty deployment cards and a floating five-item checklist compete. Give the inline guide priority. Keep the five actionable milestones, per-user dismissal and direct deployment choices accessible. |
| Projects and services | Project settings, Shared Variables and Compare Environments are nested, service tabs vary by kind. Offer direct contextual jumps, require a project and two environments for comparison, preserve service deep links, edits and the discard prompt. |
| Replay, Logs, Activity | Keep the timeline, map, brief, project logs, history and drill-downs available. Explain purpose in search. |
| Flowprint and Blueprint | No independent Flowprint exists at this commit. Treat Flowprint as a search alias that opens the canvas Flow & Health topology. Keep Blueprint generation, import and preview separate. |
| Wire Bus and Agent Workbench | Router preview is nested in project wires. Give it its own command. Keep traces, approval prompts and MCP connection instructions distinct. |
| Automations `/workflows` | A trigger, editor, simulator and history compete. Guide the first trigger and test. Keep live runs explicit. |
| Website `/publisher` | Explain how to start with an app and connect a domain. Keep all publishing, DNS and HTTPS controls. |
| Health `/ops` | Prioritize urgent services and distinguish empty from filtered results. Keep goals, alerts, playbook previews, reports and action history. |
| Backups `/backups` | Lead with schedules. Keep restore verification, rotation and audit accessible along with integrity and temporary-storage warnings. |
| Stacks & AI `/stacks` | Category filters and setup previews need a hardware and privacy planning path. Keep stack recipes, local-only constraints, setup permissions and no-match recovery. |
| Login `/login` | Keep authentication separate, sign-in recovery and session expiry intact. No new public entry into protected tools. |

## Progressive disclosure

* Default to **Simple** on first render and on invalid or inaccessible storage.
  Use one explicit Simple / Pro control on each dashboard page. Persist a validated
  `simple` or `pro` in localStorage, keep the in-session choice when storage fails
  and sync other tabs. Switching density never remounts a draft or changes access.
* Show **Workspace**, **Automations**, **Website**, **Stacks & AI**, and
  **Health & Backups**. Health and Backups retain distinct URLs. Expose both via
  the group or More tools, mark exactly one current route. Simple favors Canvas,
  Grid, project, search, status, notifications and creation. Pro restores the
  technical toolbar, filters, descriptions and canvas chrome. Active views,
  blockers, errors and security prompts stay apparent in either mode.
* **More tools** and **Cmd/Ctrl+K** use the same searchable, keyboard-operable
  command catalog. Support aliases, arrow keys, Enter, Escape, visible focus,
  trapped Tab and focus return. Include all dashboard routes, project panels,
  creation and review actions, help, refresh, canvas tools, replay, the router,
  and only the applicable service tabs. Commands may open a review, never
  approve, deploy, spend or delete on their own. Use typed, allowlisted
  destinations. Retain navigation guards, route unload protection, project
  scope, permission checks and existing service, tab and filter parameters.
* First run has **1. Pick a goal** (launch an app, private AI, business
  automation), **2. Connect or run Local AI** (hardware-matched model or
  cloud privacy preference, optional for non-AI goals), and **3. Launch**.
  Open app templates, prefilled AI setup or the workflow editor. App and AI
  setup prompt for a missing project or environment. Automations can start
  without either. Keep Blueprint available from Add app and More tools.
  Back, dismissal and resuming the guide must be possible without side effects.

## Visual and motion contract

Use the installed Geist faces and existing light/dark contrast tokens. Use a
4px spacing grid, 20–24px titles, 14px controls and 12px metadata. Favor a
single accent, crisp hairlines, quiet layered surfaces, subtle shadows and
visible focus. Avoid decorative gradients that compete with status.

| Token | Value | Purpose |
| --- | --- | --- |
| `--motion-fast` | 120ms | hover, focus, selection rings |
| `--motion-base` | 180ms | overlays, palette, density, skeleton and deploy changes |
| `--motion-panel` | 240ms | drawers and a single wire pulse |
| `--ease-out` | cubic-bezier(.2,.75,.25,1) | short reveals and elevation |
| glide | 220ms spring, bounce 0 | shared layoutId indicators and spatial changes |

Cap stagger at 24ms per item within a 260ms entrance. Elevate the node interior
by at most 1px without interfering with canvas coordinates. Avoid perpetual
decorative loops. Put MotionConfig reducedMotion="user" at the app root and
respect reduced motion for JS fades, layout, canvas moves, CSS transitions,
animations and scrolling. All state, health and loading text survives without motion.

## Local AI and privacy schema

The [Local AI catalog](ai-nodes.md#plan-hardware-and-privacy) has 17 entries
with hardware badges. Six can prefill a chat model connection. The other 11
describe companion tools. Treat hardware figures, licenses, latency and
compression as planning guidance that users should verify.
No download, remote verification, agent execution or installation follows a
selection. Keep catalog and plan data free of URLs, credentials and prompts.

* Each preset has an id, name, kind (model, quantized, cache, tuning, routing,
  voice or agent), hardware badge, applicable RAM guidance, summary, requirements
  and optional editable model alias for supported chat drafts.
* The shared plan is `{presetId: string, tier: "local" | "tee" | "policy", turboQuant: boolean}`.
  Validate identifiers, tier and flag. Use the same selector in onboarding,
  AI setup, Stacks and Compute Router. Preserve existing manual and provider
  presets, secret clearing, allowlists, probe health, reviewed wiring and legacy records.
  Hardware fit is distinct from current availability or verified privacy.
* Include Inkling 2 Mini, Qwen4-35B-A3B, Meta Muse Glimmer 1.5, Nemotron 3.5
  Lightning and NeMo Switchyard routing. Include Loyal 6GB (patched llama.cpp
  mandatory), Unsloth 1-bit DeepSeek V4.1-Flash, optional TurboQuant KV-cache
  guidance and Unsloth Inkling LoRA for human writing. Distinguish file size
  from working memory and note runtime dependencies.
* Include Caramel-2, Ego Persona-Voice + open-cascade (avoid the hosted try
  page), Muse Duplex and the NOCA, Freefall, Skyfall, Opensky and DeskDive
  agents. Voice, screen control, routing and tuning tools are companion setups.
  Explain runtime and permission requirements before use.
* **100% Local / Self-Hosted** targets “Nothing leaves your machine.” Explain that
  this requires the complete stack on-device and no forwarding. Self-hosting on
  another server crosses the device boundary.
* **Verified Hardware TEE Confidential Cloud** targets encryption inside
  verified enclaves. Tinfoil, Maple and PPQ.AI are candidates to check on
  confidentialinference.net. Require independent attestation. A name or URL
  alone cannot establish verification.
* **Policy Zero-Retention Cloud** depends on a provider's contractual promise.
  Explain that hardware does not enforce this promise. In every tier distinguish
  a requested goal from an enforced rule. Router preview must not endorse
  unsupported guarantees. Preserve existing routing, budgets, hard-local
  stacks and private/restricted-PII locality.

## Release checks

* In **Overview**, use the service role for the Open link and prefer a valid
  HTTPS URL. For apps and Compose without a valid URL, **Add domain / Expose URL**
  opens Networking. Keep the service centered between its upstream inputs
  and downstream outputs in the [wire diagram](dashboard-guide.md#service-connections).
* Keep wires attached while dragging nodes. Drag the background to pan.
  Support Ctrl/Cmd+wheel, trackpad pinch and zoom controls from 45% to 220%.
  Arrow keys move a focused node or pan the diagram. `+` and `-` zoom, and
  `0` fits and resets the layout. Respect reduced motion and keep these
  adjustments separate from the saved project canvas.
* For a new **Add AI Node** connection, start with **Cloud / ChatGPT & Hosted**
  or **Self-Hosted / Local AI**, then ask for a provider or runtime. Reveal
  fields as needed. Keep **Advanced options** collapsed by default.
* In **Website**, let people open project sites and return to Workspace to
  manage deployments. Owners and administrators can record a shared team
  access plan. Each site still enforces visitor authentication.
* In **Automations**, preserve the **Agents** tab in the URL and keep edits
  across tab switches. Show connection status, support prompt handoff and
  require review of drafts before saving.
* In **Backups**, explain both starting modes under **What does this store?**
  Each schedule covers one database or volume. **Back up Everything** needs
  extra setup for other sources.

## Acceptance

Review the six dashboard paths, login, API routes and server actions for
compatibility. Test persistence, filtering, navigation, keyboard handling, service
tab applicability, guard behavior, planner data, privacy boundaries and all
preset families with Vitest. Run npm test, npx tsc --noEmit, npm run lint and
npm run build in dashboard using installed dependencies and disabled telemetry.
Use local fixtures for any visual checks. No external servers, deployments,
production credentials, pushes or PRs.
