# Switchyard 1.0 platform guide

Sign in to the dashboard and choose a tool next to Workspace. An owner or administrator can use all five tools. Members can browse Stacks and read setup guides. Members, editors and viewers can read the site directory for projects they can access. Generating a blueprint, running a simulation and reading operational data require an owner or administrator. Site access plans are shared within the organization. Workflow, publisher history and backup records belong to the current user in the current organization.

## Before using real data

- Set `SWITCHYARD_STORE_URL` to a persistent PostgreSQL database. The dashboard creates `platform_state` on first use. Without a store, records in `platform_state` live only in the current server process and disappear on restart. Use persistent storage for multiple replicas.
- Keep the dashboard data directory private and persistent. The `site-access` folder beside `SWITCHYARD_AGENT_KEY_FILE` stores access plans. Without a configured key file, the dashboard uses `data/site-access` in its working directory.
- Keep `SWITCHYARD_SESSION_SECRET` stable and back it up separately. The dashboard derives encryption, signing and audit keys from it. Changing it without migrating encrypted records will make them unreadable. Backup files have a separate key.
- Run the dashboard as a long-lived Node server. It scans for due workflows and backups every 15 seconds. Use five-field UTC schedules, for example `0 9 * * 1-5` for weekdays at 09:00 UTC. A missed series runs once when the server resumes.
- Saved schedules and signed deliveries can run after sign-out. During offboarding, pause or delete workflows, revoke sender keys and remove backup source grants before removing account access. The background worker runs without a browser session.
- Use descriptive public names and identifiers. Keep passwords, tokens and personal data out of labels, comparison values, stack settings, display names and audit search terms.

## Workflows

1. Open `/workflows`. Choose a schedule, webhook or forwarded email. Add up to 24 steps including both sides of each branch. Use internal steps to record or require a field, and conditions to select the next steps.
2. Try a sample JSON payload. A dry run traces branches and validates internal fields without sending requests, messages or prompts. Simulated external steps supply no real response data.
3. Save the workflow. Confirm a live run when ready. The inspector shows timings and outcomes for up to 20 runs. Pause to stop future triggers. An in-flight request can still complete. Re-enter URLs, message text and prompts when editing because the server withholds them on reads.

HTTP steps call public HTTP or HTTPS endpoints using GET or POST. Notifications post a fixed JSON message. Requests never follow redirects or forward the incoming payload. For AI steps, set `SWITCHYARD_WORKFLOW_AI_SOCKET` to an absolute Unix socket serving an Ollama-compatible `POST /api/generate` endpoint and set `SWITCHYARD_WORKFLOW_AI_MODEL`. Use a trusted, offline local adapter. An optional `SWITCHYARD_WORKFLOW_AI_SHARED_SOCKET` can handle steps that permit sharing. Once a local-only AI step runs, later inference stays local. Prompt substitutions like `{{subject}}` read top-level scalar fields. The response must match the declared field names and types.

### Workflow agents

Open **Agents** at `/workflows?tab=agents`. Choose a [configured driver](../dashboard/AGENT_RUNTIME.md) or a saved AI provider. For an API key, use the Local AI setup link, save the connection in Workspace and refresh the list in Agents. A model key authenticates to the provider only.

Describe the automation without secrets or URLs. **Create draft** sends the description to the selected provider. You can also copy the prompt, use your own agent and paste its JSON reply. Review the draft in the builder, fill in any destinations and try a dry run. Saving a new workflow activates it. Replacing an existing workflow overwrites its steps.

For an agent working in an authorized browser session, expand **Create, edit and run via the API** and copy the instructions. Review each save and approve live runs separately. Never paste session cookies into a prompt.

### Signed deliveries

Use the workflow's delivery URL, `/api/workflows/{id}/webhook?scope={scope}`. Configure the same random 32 to 128 character base64url signing key on both sides. Rotate the key in the studio to set a new shared value. Automatically generated keys stay private, so setting a shared value is necessary to connect a sender.

Send a server-to-server JSON POST of at most 64 KiB, without browser headers, authorization or cookies. Use the exact UTF-8 body sent on the wire. In Node.js the sender can calculate the two headers as follows.

```js
import { createHmac } from "node:crypto";

const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", signingKey)
  .update([timestamp, scope, id, rawBody].join("."))
  .digest("hex");
const headers = {
  "content-type": "application/json",
  "x-switchyard-timestamp": timestamp,
  "x-switchyard-signature": "sha256=" + signature,
};
```

The dashboard rejects clock differences greater than five minutes and duplicate signatures in the acceptance window. For email, use a trusted forwarder that authenticates the sender before signing. Include `from` and `to` as single email addresses. Switchyard checks the sender list and exact recipient.

## Project sites and publishing

Manage deployments in Workspace. In `/publisher`, select a project to open its configured websites and dashboards. Expand **Role & team delegation** to review or edit the shared access plan. Public includes everyone. Role-restricted includes the selected teams. Private reserves access for Admin / C-Suite, who have full access in every plan.

These plans record who should have access. Configure and verify sign-in and permissions on the website itself. Saving a plan leaves visitor access unchanged. For applications, **Review sign-in settings in Workspace** opens Basic auth settings for the entire app.

Owners and administrators can expand **Advanced** and select an application for domain checks, previews, releases and publishing. To publish an existing app, connect a source in Workspace first. You can inspect filenames or a package manifest locally to detect the framework. Publishing builds the connected source. The selected local files stay in the browser.

| Preset | Expected output |
| --- | --- |
| Next.js | `.next` |
| Vite or Astro | `dist` |
| Static HTML | `public`, `dist`, `build`, `out`, `site` or `www` |

Choose an existing domain and check its A, AAAA and CNAME records, apex or www redirect, certificate and HSTS readiness. These checks leave DNS and TLS settings unchanged. Run uptime checks on demand. The monitor keeps 50 samples per binding and marks the site down after the selected number of consecutive failures.

A signed preview opens the current public release for the same signed-in account. It expires after 1 to 1,440 minutes, or when the release or binding changes. It does not create a staging environment. To roll back, compare the release summaries and select a previous successful release with a saved registry image. Database contents and settings stay in place.

## Health

Use `/ops` to review service status, likely causes, next steps and the daily text or Markdown digest. Set uptime, latency and error goals. Acknowledge alerts after reviewing them. Results depend on available telemetry, including up to 24 hours of traffic and Publisher samples, five minutes of resource readings and 15 minutes of recent logs. Sparse, on-demand probes cannot establish uninterrupted uptime.

Preview an action and review its effects before confirming. Restart stops and starts the service and can briefly interrupt access. Skip the build cache changes future builds until disabled in Build settings. It leaves application data caches intact. Rollback uses a previous successful saved deployment. Memory guidance recommends a change and leaves limits alone. Review the action history afterward.

## Backups and recovery

Follow [Backup storage](BACKUP_STORAGE.md) to grant access to individual PostgreSQL, Redis and volume exporters. In `/backups`, choose a starting mode and create one schedule per approved source. **Everything** requires separate copies of settings, environment variables, workflows and logs outside those sources. Keep 1 to 100 verified copies per schedule. Check the first run and keep an independent off-site copy.

For a restore dry run, provide a base snapshot and consecutive PostgreSQL WAL segments or Redis or volume increments. Each part links to the previous ID. Use UTC timestamps, uncompressed byte counts and independently measured SHA-256 checksums. The dry run compares the submitted data, tests reachability and adds 20% working space. Redis and volume targets must be exact part end times. The exporter captures full snapshots. Arrange WAL archiving separately. Test a real restore on an isolated host.

The rotation guide manages Switchyard signing keys. Generate a replacement, enable dual verification, verify it, cut over and revoke the old key. Only versions and stages are visible. Third-party credentials and the dashboard master secret require separate rotation. The audit viewer checks the authenticated chain before filtering the newest 500 events. Keep separate evidence outside this database to detect restoration of an entire older database snapshot.

### CLI

Use the `switchyard` binary from `switchyard-cli`. Provide `SWITCHYARD_DASHBOARD_URL` as a trusted public HTTPS origin with a DNS hostname. Set `SWITCHYARD_SESSION_COOKIE` through a secret manager to the sealed `switchyard_session` value alone. The recovery client refuses private or mixed DNS answers and redirects. Use the dashboard for installations reachable only over private addresses.

```sh
switchyard backup schedules
switchyard backup rotations
switchyard backup pitr --dry-run < manifest.json
```

`switchyard dr` is an alias. For the following manifest, replace the placeholders with the original and independently scanned 64-digit hexadecimal hashes.

```json
{
  "kind": "postgres",
  "targetTime": "2026-12-24T09:10:00Z",
  "availableBytes": 4000000,
  "chain": [
    {
      "id": "base-1",
      "type": "snapshot",
      "parentId": null,
      "start": "2026-12-24T09:00:00Z",
      "end": "2026-12-24T09:10:00Z",
      "bytes": 2000000,
      "sha256": "<original hash>",
      "observedSha256": "<scan result>"
    }
  ]
}
```

## Stacks

Search `/stacks` or choose Business, Home or Regulated. Read the guide and adjust public settings. Preview and download the Compose file, provision its required secrets in the deployment environment and review networking before deploying. Imports for staff intake use inactive n8n workflows. Bind credentials in n8n, test the Kanboard queue with a reference number and activate the workflow only after access is restricted.

The law firm blueprint requires local Ollama with preloaded models. Keep the private gateway, vault and inference networks separate. Use a Docker engine supporting [isolated bridge gateways](https://docs.docker.com/engine/network/port-publishing/#gateway-modes). Leave online providers disabled. Verify isolation on the target host before handling confidential data. Run CI only for trusted repositories. Some images use exact version tags and others also include digests. If your deployment requires immutable content, resolve and approve the remaining digests in your registry.

See the [security and accessibility review](SECURITY_AUDIT_0.5.0.md) for the tested boundaries and remaining deployment checks.
