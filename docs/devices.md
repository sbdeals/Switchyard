# Devices & AI

Open **Devices** as a workspace owner or admin. Use the dashboard and CLI
from the same build. A computer can contribute capacity without a dashboard
account. A person or agent needs a separate invitation to manage work.
The published 1.2.0 dashboard predates Devices. When testing a checkout,
build its [matching dashboard image](macos-verification.md#check-this-branch).

## Start with a model

Open **Devices → Models** to see the workspace default and each project's
choice. The **Built-in analyzer** checks apps locally. Open-ended chat
requires a connected model.

1. Choose **Connect model → Discover** and pick a model under **Found on
   the dashboard host**. To enter the details yourself, choose **Connect
   model → Add endpoint**. Check the protocol, server address, model ID and
   display name, then choose **Save connection**. This saves the connection
   for the workspace without sending a prompt or changing the default.
2. To check the connection, choose **Test → Run test**. It sends one short
   request without project data and may use credits.
3. Choose **Review** beside the model to set the workspace default. To
   change just one project, close the list, choose **Override** or **Edit**
   beside the project, then **Review** beside the model. Check who can
   receive chat history and project details, then choose **Confirm selection**.

New Workbench chats and workflow drafts use this choice. Existing chats
keep their driver. **Change** reopens the workspace model list.
**Pin here** keeps a project's current model even if the default changes.
To undo a pin, choose **Edit → Follow workspace default → Confirm selection**.
Failed replies use built-in checks. **Remove connection**
deletes the saved key across the workspace and switches affected settings to
the built-in analyzer. The model stays on its host.

Discovery checks the dashboard host's loopback and, inside Docker,
`host.docker.internal`. It tries Ollama on 11434, LM Studio on 1234,
llama.cpp on 8080 and vLLM on 8000. A server listening only on your laptop's
loopback cannot be reached from a remote dashboard or a separate container.
Use a worker on the laptop to share it. For other servers, enter an
OpenAI-compatible chat, Ollama or Anthropic-compatible Messages endpoint.
API keys require HTTPS or loopback. Switchyard stores keys encrypted and
displays only whether a key is set.

To use a local GGUF file, install llama.cpp with `llama-server` on PATH and run
`switchyard ai load "./my-model.gguf"`. The process serves the file on
127.0.0.1 port 8080 until you stop it. Use `--port` to choose another port.
Load only trusted files. Switchyard does not download models for you.

For existing subscriptions, follow the
[isolated CLI driver setup](../dashboard/AGENT_RUNTIME.md) for Codex CLI,
Claude Code or Gemini CLI on the dashboard host. Sign in with the supported
CLI in its own account. Only enabled, available drivers appear as choices.
Keep subscription credentials, dashboard sessions and app secrets separate.

### What a successful test means

**Run test** and `switchyard ai test <id>` check whether the selected model
generates text. For a project pool, use
`switchyard ai test <id> --project <project-id>` with the `id` under
`pool` from `switchyard ai discover --project <project-id>`. These commands need
the dashboard URL and an owner or admin session as described in the
[CLI guide](../cli/README.md#manage-devices-and-ai).

HTTP model tests request up to 64 output tokens. Valid text at the limit
counts as success, including a llama.cpp reply ending in `length`. The
test returns status and latency without the generated text. Empty replies,
refusals, tool calls and provider errors fail the check. Normal AI jobs,
Workbench replies and workflow drafts still require complete answers.
Update older workers to use the shorter test on shared models.

## Pair a computer

1. Open **Devices → Computers → Pair computer**. Enable **App hosting with
   Docker**, **A local model**, or both. For health checks alone, leave both
   off. If sharing a model, choose the server running on that computer.
2. Choose **Get code**. Run the displayed command on the computer you're
   pairing and paste the one-time code at the private prompt within ten
   minutes. Keep the terminal open. The same steps work on Linux, Windows
   and macOS.
3. When the computer connects, choose **Review device**. If you closed the
   dialog, choose **Review** in the list. Check the address and compare the
   fingerprint with the one in the terminal. Check the box if they match.
4. Select roles and at least one project, or leave all roles off for health
   checks alone. Membership defaults to **Until revoked**. Set a shorter
   duration if needed, then choose **Approve device**. If the ten-minute
   review window expires, pair again.

Use HTTPS for a remote dashboard or a private loopback tunnel. A localhost
address always means the machine running the CLI. Pairing authenticates the
worker to the controller. It grants no dashboard session, management rights,
Docker socket access to the controller or shell access to the worker.

Keep the join command running. Ctrl+C disconnects it. Run the same command
again to resume an enrollment. To replace it, revoke the old membership
first and add `--pair`. Pair again to authorize a different LAN address.
Open **…** beside a computer to see its CPU, RAM, storage, GPU when detected,
IP, platform, models and job slots. Choose **Manage access** to change its
roles, projects or expiry. Only approve computers you trust with project inputs.

| Role | What it does |
| --- | --- |
| Host apps | Runs an approved HTTP image in a local Linux Docker engine. On Windows use Docker Desktop with Linux containers. On macOS you can also use Colima or OrbStack. |
| Share capacity | Accepts untargeted requests for a compatible model or, with Host apps, previews. |
| Receive AI work | Accepts requests addressed to this computer and a model it serves. |
| Provide failover | Takes over compatible targeted work when another machine drops out. App replacements also need Host apps. |

### Use a separate worker home

A different `HOME` can hide the Docker context that points to Colima.
From your usual account, check the selected socket first. For the default
Colima profile, capture its absolute path before changing `HOME`.

```bash
docker context inspect --format '{{.Endpoints.docker.Host}}'
socket="$HOME/.colima/default/docker.sock"
worker_home="$HOME/.switchyard-worker"
mkdir -p -m 700 "$worker_home"
HOME="$worker_home" SWITCHYARD_CONFIG="$worker_home/config.json" \
  switchyard join https://dashboard.example \
  --allow-apps --docker-socket "$socket"
```

Replace the dashboard address and socket with your own. Reuse this home,
config path and flags each time you resume. Keep the worker home private
because it holds the enrollment. `--docker-socket` requires `--allow-apps`.
It selects one local Unix socket or Windows named pipe, bypassing context
lookup. If that engine is unavailable the worker stops. Remote Docker
connections over SSH or TCP are rejected. AI-only workers can omit both flags.

## Move an app and keep its address

1. Join two computers with `--allow-apps`. Approve **Host apps** on both for
   the same project. Give the standby **Provide failover**. For a shared pool,
   select **Share capacity** on each host instead.
2. In **Devices → Jobs → App preview**, choose the project. **Run on**
   defaults to **Shared pool**. Choose the first computer to target it, or
   start from **Preview** beside that computer. Check for **Portable**, try
   `nginx:alpine` on port 80 or an approved app that writes to `/data`, then
   choose **Start preview**.
3. In **Recent jobs**, choose **Open app** and bookmark the link. Sign in as a
   workspace admin to open it from another computer. When the app is ready,
   choose **Details → Move**, select a destination and choose **Move app**.
   Picking a specific computer takes a pooled app out of the pool and ends
   project operators' control of it.
4. Switchyard pauses requests, saves `/data` and restores the app on the
   new computer. Check **Recent jobs** for the host and last save. Keep
   using the same link. **Stop app** closes the link and permanently deletes
   the saved files and databases once you confirm.

The dashboard is the only route to a portable app. Each worker makes outbound
connections and runs the app on a private Docker network with no published
port. Only the current lease can receive a request or commit a checkpoint.
Each response waits for a consistent, encrypted save of `/data` on the
dashboard volume. This includes files and embedded databases such as SQLite
with their journals. Use a disk-backed volume for the dashboard. Back up
`device-data/` with the device ledger, the matching session secret and
the original Dokploy URL. Run one dashboard writer for this volume.

During a planned move the outgoing app stays frozen through its final save.
The dashboard retains the source checkpoint through restore verification and
the new host's HTTP health check. On a failed move it can retry on the
original host. If a computer disappears, its lease lapses within 30 seconds.
A standby restores the last committed copy. Background writes between
snapshots (normally about 10 seconds apart) can be lost on a crash. If the
connection drops while a request is in progress, check its result before
resubmitting. The controller does not replay an uncertain write.

### Choosing a compatible image

Use a Linux Docker engine with cgroup v2. The worker accepts `nginx:alpine`
and `traefik/whoami:v1.11.0`. For another Docker Hub image, pull it on each
host, then add `--allow-image studio/web:1` with the exact tag or digest to
each join command. Use the same image version on all hosts. Only approve
hosts you trust with the project's app and data.

- The app must run as UID 65532 with a read-only root, no image-declared
  volumes, no external networking and a healthy 2xx response to `GET /`.
- Store persistent files and database journals in `/data`. Its private,
  bounded scratch volume allows 32 MiB, 4,096 entries and a 16 MiB compressed
  checkpoint. Use ordinary files and directories. Links, special files and
  unsupported archives fail closed. Files in `/tmp` and memory are temporary.
- The isolated viewer supports text, images, HTML, local forms and relative
  fetch calls. Requests are limited to 64 KiB and replies to 4 MiB. Cookies,
  authorization, redirects, upgrades and access to the dashboard DOM are
  blocked. Use a [regular deployment](dashboard-guide.md) for a public
  domain, external databases, large volumes, or an unrestricted web app.
- Older workers and the explicit `--direct-apps` option run stateless
  previews with worker-local links. `--lan` opts into unauthenticated HTTP
  on a private IPv4 interface. Keep sensitive content out of those previews.
  Portable apps never fall back to direct mode.

## Send a prompt

Share a local model with `--ollama http://127.0.0.1:11434` or
`--openai http://127.0.0.1:8080/v1`. In **Devices → Jobs → AI request**,
choose a project, the shared pool or a computer, and a local model. Enter
your prompt and choose **Send request**. The computer handling the request
can read your prompt. Leave out secrets. Only you can open **View reply**
in **Recent jobs**.

To use that model for project chats, grant **Share capacity** for the
project. In **Models**, choose **Override** or **Edit** beside the project,
then **Discover**. Look under **Project computers**.

A worker accepts one concurrent job by default. Set `--slots` from 1 to 16.
Each identity can have eight active jobs including two previews. Each project
can have sixteen including four previews. The workspace limit is 64 jobs.
Closing a tab leaves the job running. Under **Details**, choose **Stop
preview** for a direct preview or **Stop app** for a portable app.

Under **Computers → …**, **Drain** stops new assignments and gives apps up
to a minute to move. Saved apps wait for a compatible host if needed. Use
**Manage and resume → Save and resume** to accept jobs again. Draining
starts automatically one minute before expiry. A lost heartbeat invalidates
placements after 30 seconds.
A replacement requires a compatible online device with spare capacity.
In-flight AI work may restart. **Revoke** invalidates
the worker credential. A disconnected worker stops when its lease expires.

## Give a teammate access

Open **Devices → Access → Invite**. Name the person or agent and choose one
project. The default is **Viewer** for one day. Access can last up to 30 days.
Choose **Review access → Create access token**. Copy it before closing the
dialog and share it privately. Anyone holding it can use the role until
expiry or revocation.

A viewer can read project job status. An operator can submit and cancel
shared work, send app requests, move between pool hosts and resume a paused
pool app. Stopping a pooled app deletes its saved data, even when a teammate
started it. Neither role can manage computers, choose a specific host,
change AI settings, invite people, read other users' replies or administer
the dashboard.

Use the token as `SWITCHYARD_TEAM_TOKEN` in a separate account with the
[CLI](../cli/README.md#manage-devices-and-ai) or
[scoped MCP tools](../mcp/README.md#dashboard-jobs-and-ai). Under **Access**,
check **History** or choose **Revoke** beside the token. Revocation ends
access immediately. Submitted jobs continue. For permission to
start or stop a deployed service, use a separate
[service grant](../mcp/README.md#share-one-project).

Switchyard fences work and revokes grants before deleting project services.
Failed cleanup may require issuing fresh grants. Standard installs automatically
recheck projects and admin authority while workers, model requests or team
clients are active. They use the dashboard's configured Dokploy collector
account. Changes in Dokploy are checked on the next request after 30 seconds.
Device revocation, grant expiry and project removal still fence access at
the controller. Refreshing the inventory never renews a membership.

For manual installations, configure the dashboard's existing `DOKPLOY_EMAIL`
and `DOKPLOY_PASSWORD` for an admin of the same workspace. Keep them on the
dashboard server. Without this account, Devices indicates manual verification
and an admin inventory is valid for at most 24 hours. Failed automatic checks
block detached work. After a full 24-hour lapse the next verified inventory
requires **Resume** for each saved app. Removed projects cannot be resumed.

## Recover an interrupted metadata write

A busy error can mean a second writer is active. Retry first. After a crash,
a lock may remain in `devices/`, `team/` or `ai-connections/` next to the
file named by `SWITCHYARD_AGENT_KEY_FILE` (normally inside `/app/data`).
Without that setting the directory is `data/` in the dashboard working directory.

1. As the installation operator, stop every dashboard process and replica
   that can write this volume. Disable automatic restarts during recovery.
2. Verify no writer has the volume open. Back up the directory and preserve
   the matching session secret securely. Never remove a lock just because
   it is old. If writer ownership is uncertain, leave it in place.
3. Move only the affected orphaned `*.json.lock` file to a private recovery
   directory outside the metadata tree. Leave the JSON data, temporary
   files, encryption keys and other locks intact.
4. Start one dashboard instance. Verify the affected inventory and audit
   history and revoke any uncertain grants. Restore other replicas only
   after verifying normal operation. If the ledger cannot be read, stop
   and restore a consistent backup with its original key.

### Resume a project after an interrupted deletion

A `team/retire-<operation>.lock` file marks a particular project deletion.
A second attempt cannot reopen the first attempt’s permissions. If a crash
interrupted cleanup, first follow steps 1 and 2 above and check the services
left in Dokploy. If the original project still exists and should accept new
work, match its organization and project IDs against the marker contents.
Append `.recover` to that exact filename, without changing the file contents.
Start one dashboard and open **Devices** as an owner or admin. The verified
project listing must include the original project for recovery to proceed.
Only the matching interrupted operation can be cleared. Old grants and jobs
stay revoked. Explicitly approve any new access.
