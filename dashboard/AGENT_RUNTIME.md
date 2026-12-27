# Agent

Sign in to the dashboard with your Dokploy account. Open **Workspace → Agent**
next to Canvas and Grid. Select a project and, for a deployment, one environment.
Start with **Tools → List apps** to check the scope. Use a service ID if names
overlap.

- **Ask in chat.** With a connected model, try “Check Orders and read its last
  20 log lines. What failed?” The model can request one tool at a time and use
  its result to choose the next step, up to 12 calls per turn. A pending
  review, failed call, repeated identical change or inventory change ends
  the sequence. Refresh after adding or removing apps or projects.
- **Choose a tool.** Open the wrench beside the message field. Search the
  [57 tools](src/lib/agent-runtime/tools/catalog.ts) by name or purpose,
  fill in the fields and run or review that one request. This skips the
  model call. The **Built-in analyzer** can answer questions without a
  connected model. You choose tools yourself when using it.

After a change, verify the result. For example, follow a deployment with
**Check app health** and **View recent deployments**. **Stop** can interrupt
a turn. A request already sent may still finish. Check [receipts](#storage)
and the affected service before retrying.

## Your settings

Open **Agent settings**. The display name is personal across projects in
your organization. Tool permissions belong to your account in the selected
project and apply to chat and direct requests on every model, local or
subscription. External [MCP clients](../mcp/README.md) have separate access.

| Access | What happens |
| --- | --- |
| Read only | Allow the 22 read tools and block changes. |
| Ask first | Allow reads and ask each time one of the other 35 tools runs. Default for accounts with edit access. |
| Full access | Run all available tools without approval, including shell commands, deletion and restores. |

**Upgrading from the four-action version?** Previous Full access settings
become Ask first. To opt back in, select **Full access** in each project
and choose **Allow full access**. A chat message can now trigger changes
immediately.

Use **Customize tools** to override a preset. **Allow** runs immediately,
**Ask** opens a review and **Deny** blocks the tool. For example, keep
Ask first, set **Read logs** to Ask and **Run a shell command** to Deny.
Choose **Review settings**, check the exceptions and save. Changing presets
clears exceptions. Exceptions can enable changes under Read only, within
your Dokploy role and server grants.

Owners, admins and editors can use connected models and customize access.
Viewers use the built-in analyzer and permitted reads only. Tools require
a current session and a stable Dokploy user ID. Some also require an
administrator or extra server setup as described below.

For a pending request, check the project, environment and input, then choose
**Approve once** or **Reject**. Typing “yes” does not approve it. Approval
runs that request and returns the result in chat. Send a follow-up to
continue. Reviews expire after 15 minutes. Request a fresh review if the
model, settings, project state or target changed.

**Request a secret** (`ask_for_secret`) still requires private input under
Full access. Check the app and variable name, enter the value in the private
field and choose **Save and deploy**. Keep credentials out of chat, tool
arguments and commands.

## Models and progress

Manage saved connections in [Devices → Models](../docs/devices.md#start-with-a-model).
Select the model name in Agent to switch responders. Open **What the model
receives** in Agent settings to see the chat instructions and tool signatures.

Each connected model receives the same tool format. Only a complete,
valid tool request from the model can trigger a call from chat. The
dashboard checks permissions before running it. Invalid requests are
skipped. If the model is unavailable, the **Built-in analyzer** can answer.

Live updates show the current check. Direct Ollama also reports the number
of characters received. Answers appear after validation, redaction and storage.
The selected provider can receive your redacted question, session summaries,
service and variable names, status, dependencies and redacted tool results.
These can include logs, document text and shell output. A follow-up can include
the preceding model turn's results, including operations you approved, if the
model and permissions stayed the same. Manually selected tools keep their
results in the dashboard. Redaction can miss
unlabeled secrets. Review access to sensitive reads before connecting a
provider. Treat text from apps, logs and files as untrusted.

Graph reads omit logs by default. Diagnostics request sanitized excerpts for
up to six local services, each limited to 40 lines and 4 KiB. **Read logs**
separately requests 10 to 200 lines of app or deployment logs. Large graphs
may require selecting one environment.

## Tool setup

Set environment variables on the **dashboard server**, then restart it.
Inside Docker, use paths mounted into the dashboard container. Replace the
example IDs with Dokploy IDs. Folder and kit grants match the organization
and project exactly, across environments. Omit `organizationId` only if
the account and project have none. Leave unused integrations unconfigured.

### Shell commands

**Tools → Run a shell command** (`run_in_app`) uses Docker exec in the
selected app's container. Try `pwd` to check the working directory. The
dashboard needs access to `DOCKER_SOCKET` (default `/var/run/docker.sock`).
The app needs `sh` and exactly one running local container with verified
ownership labels. A container restart invalidates a pending review.

The command runs noninteractively with the container's permissions. It can
read credentials, write to mounted volumes and contact network services.
Inspect the entire command before approving it. **Allow** lets a model run
commands without another prompt.

- Supply up to 2,000 characters. The wrapper uses a 60-second limit when the
  image has `timeout`. The dashboard stops waiting after 65 seconds. Check
  for continuing processes and partial changes after a timeout or disconnect.
- Docker capture is limited to 200,000 bytes including framing. Chat retains
  up to 24,000 characters of redacted tool output. The model may see less.
- Expand **Request details** in chat to inspect the redacted command, even
  when Full access ran it automatically. The command stays out of the
  separate receipt list.

### Shared folders and coding

Only owners and admins can use shared folders for files, publishing and
document imports. Mount dedicated, non-overlapping directories. Keep
launcher paths, dashboard data and secrets outside them. For example,
set `AGENT_OWNER_FOLDERS` to the following JSON array.

```json
[
  {"organizationId":"org1","projectId":"shop","name":"Docs","path":"/mnt/docs"},
  {"organizationId":"org1","projectId":"shop","name":"Site","path":"/mnt/site","write":true}
]
```

Check **Browse shared folders**, then use names like `Docs/invoice.pdf`.
Grants default to read only. Writes need both `write: true` and a writable
mount. Hidden entries and links are blocked. Copies in the chat workspace
last up to 15 minutes in memory (50 MiB and 2,000 entries per copy). Recover
overwritten or trashed items manually from the share's `.switchyard-trash`.
`ask_for_access` records a request in chat. The operator must make any
folder or network change separately.

For publishing, `publish_folder` takes an explicit path such as `Site/blog`.
`deploy_folder` chooses the only shared root or one matching the app name.
Check the source and address first. A read-only grant still allows
publishing. Set `private` to true to skip creating a public address.

UTF-8 text works directly. For PDF, DOC, DOCX, XLS and XLSX, set
`SWITCHYARD_AGENT_DOCUMENT_READER=/opt/switchyard/read-document` to a
trusted executable. It receives the lowercase extension without the dot
as its only argument and file bytes on stdin. Return UTF-8 text on stdout
within 20 seconds and 8 MiB.

For **Delegate a coding task** (`give_to_coder`), set
`SWITCHYARD_AGENT_CLI_USER_ID` to one owner or admin's user ID and
`SWITCHYARD_AGENT_CODER_DIR=/opt/switchyard/coders`. Install separate
`codex` or `claude` executables there. Isolate the signed-in profile, limit
network access to the provider and allow edits only in the temporary
working copy. Forward the [coding arguments](src/lib/agent-runtime/tools/coder.ts)
and stdin, return native JSON on stdout and clean up child processes. The
launcher has 270 seconds and 1 MiB of output.

Specify **Who** to choose the coding provider. If omitted, check the
provider in the review. It may receive the job and folder contents even
if chat uses a local model. Use a writable share with up to 2,000 entries
and 32 MiB. Switchyard saves new and changed files back to the share and
rejects deletions. Check for partial saves on failure.

### Smart home, documents and media

Only owners and admins can use Home Assistant, Paperless-ngx and Jellyfin.
Store `SWITCHYARD_AGENT_KITS` as a secret on the dashboard server. Use one
entry per project. In this JSON example, omit unused services and replace
the placeholder tokens with scoped service credentials.

```json
[{
  "organizationId": "org1",
  "projectId": "shop",
  "home": {
    "url": "https://home.example.org", "token": "REPLACE_HOME",
    "entities": ["light.desk"], "rooms": {"light.desk": "Office"}
  },
  "papers": {
    "url": "https://papers.example.org", "token": "REPLACE_PAPERS",
    "ids": {"amount": 3, "due": 4, "toPay": 7},
    "currency": "USD", "timezone": "America/New_York"
  },
  "films": {
    "url": "https://media.example.org", "token": "REPLACE_FILMS",
    "userId": "assistantUserId"
  }
}]
```

Use HTTPS. HTTP requires `"allowHttp":true` on that service and a supported
private IP address as described [below](#optional-model-endpoints).

- **Home Assistant** exposes only the listed entity IDs. Check **List home
  devices** before enabling changes. Including locks, doors or gates can
  grant physical access.
- **Paperless-ngx** needs the amount and due date custom field IDs and the
  unpaid tag ID (`toPay`) for bill tracking. Marking a bill paid updates
  its tag only. Imports use a shared file.
- **Jellyfin** uses the assistant's `userId` for screen controls. Add
  `familyToken` for viewing history. Quick Connect requires `ownerPassword`
  and optionally `ownerUsername` (default `owner`). It grants the screen
  access as the single enabled, non-admin user named `Family`.

### Scheduled tasks

Use **Schedule a task** (`plan_task`) with a connected model, for example,
“Check Orders health” every `workday` at `09:00` UTC. Runs use the saved
project, environment and model with current permissions. Look for results
and pending approvals in **Chat history**. `planned_tasks` shows the last
outcome and next run. `cancel_task` stops future runs.

Run a long-lived dashboard and set [`SWITCHYARD_STORE_URL`](../docs/PLATFORM.md#before-using-real-data)
to PostgreSQL to retain schedules across restarts. The scheduler keeps the
current sign-in in memory only. Reopen Agent after signing in or restarting.
Runs at least 12 hours late (24 for one-time tasks) are marked missed.

### Backups and project isolation

Only owners and admins can check machine resources and open problems,
manage database backups, change project networking or delete an empty project.

- Configure a database schedule and destination under **Backups**. Use
  a storage prefix containing the exact Dokploy app name as a path segment,
  such as `backups/orders-db-abc123/`. `backup_now` requests all enabled
  PostgreSQL, MySQL, MariaDB and MongoDB schedules in scope. Verify new
  files with `list_backups`. `restore_backup` **overwrites the existing
  database**. Supply a specific `bk-…` ID when multiple copies exist. With
  only one available copy the dashboard selects it before review. Verify recovery before
  resuming writes. Redis, app files and settings are outside this operation.
- For `wall_project`, select the whole project. It needs local Docker Swarm,
  standard Dokploy networks and a verifiable local router for routed apps.
  Enabling isolation moves current workloads off `dokploy-network` onto
  a project overlay. Disabling it reconnects them. This can restart apps
  and break connections. Published ports and public addresses stay open.
  Check networks and service health after a failure or when adding apps.

## Optional model endpoints

Set these on the **dashboard server** and restart it. Each configured model
is available to owners, admins and editors for authorized projects.

| Driver | Example settings | Probe and chat paths |
| --- | --- | --- |
| Local Ollama | `SWITCHYARD_OLLAMA_URL=http://127.0.0.1:11434`, `SWITCHYARD_OLLAMA_MODEL=llama3.2` | `/api/tags`, `/api/chat` |
| OpenAI-Compatible | `SWITCHYARD_OPENAI_BASE_URL=http://127.0.0.1:1234/v1`, `SWITCHYARD_OPENAI_MODEL=local-model` | `/v1/models`, `/v1/chat/completions` |

Use a model already installed on the endpoint. Optional
`SWITCHYARD_OPENAI_API_KEY` is sent only to the configured OpenAI-compatible
server. Use HTTPS or an encrypted private connection for remote inference.
The dashboard accepts `127.0.0.1`, `[::1]`, private IPv4 and Tailscale IP
literals, excluding `100.100.100.0/24`.
`localhost` means `127.0.0.1` **inside the dashboard container**. Redirects,
other DNS names, embedded credentials, query strings and arbitrary paths are
disabled. Use a trusted endpoint that keeps the data within your intended
privacy boundary.

## Optional subscription CLIs

Set `SWITCHYARD_AGENT_CLI_USER_ID` to the designated user's Dokploy ID and
`SWITCHYARD_AGENT_CLI_DIR` to an absolute operator-controlled directory. Install
only the launchers this user wants, named `codex`, `claude` or `gemini`.
Only that authenticated user can probe or invoke these launchers.
Use a native account and CLI version that permit the requested headless use.
Verify the launcher first with `--version`, then a harmless test prompt.

Each launcher must forward argv and stdin unchanged to its isolated CLI and
return only the CLI's JSON output on stdout. Provide an unprivileged runner
with a dedicated, natively signed-in profile, no Docker socket, dashboard
credentials, hooks, plugins, MCP servers or repository access. Disable native
CLI tools and restrict network access to the selected provider. Switchyard
runs dashboard tools under the same permissions as for a local model. For
Gemini, pass through the temporary `deny-all.toml` in the working directory.
Switchyard starts launchers in a disposable directory with a clean environment.
The launcher is responsible for OS isolation and connecting to the user's
profile. Leave CLI settings unset on installations without that isolation.

## Drafting automations

Owners and admins can open **Automations → Agents** at `/workflows?tab=agents`.
The URL keeps the selected tab. Switching between **Agents** and
**Builder & runs** preserves unsaved edits while the page stays open.

Under **Agent or provider**, choose a connection and check its status.

- **Server connections** include Claude Code, OpenAI Codex CLI, Gemini CLI
  and the model endpoints above. **CLI detected** means the launcher was
  found. Login is checked when drafting.
- **Saved Local AI and hosted providers** show the last model check and
  whether a key is saved. Choose **Test connection** to refresh discovery.
  To add an API key, choose **Connect Local AI or an API key**, save the
  [AI node](../docs/ai-nodes.md) in Workspace, then return to Agents and
  choose **Refresh**.

**Create draft** sends your description and the workflow format to the chosen
agent. Saved workflows and run history stay out of the prompt. Keep credentials,
URLs, code and private data out of the description. Drafting can use paid
credits. No other provider is tried on failure.

To use your own agent, choose **Copy prompt** and give it the prompt and your
goal. Open **Paste a draft**, paste its JSON reply and choose **Check draft**.
Both paths validate the draft, clear HTTP and notification destinations and
start AI steps in local-only mode. The [server adapters for live AI steps](../docs/PLATFORM.md#workflows)
stay unchanged.

Choose **Review in builder** to start a new automation. To replace an existing
one, select it in **Builder & runs** first and choose the replacement option
when the draft is ready. Fill in destinations and try **Dry run**. Saving a
new automation activates it. **Run live** requires separate confirmation.

The API instructions are for agents acting in an authorized same-origin
browser session. Never hand an agent a session cookie. Provider keys do not
grant workflow permissions.

## Reviewing a plan

The **Agent actions** menu keeps shortcuts for restarting, deploying,
setting shared variable references and adding templates. **Set shared
variable** saves a reference for a later deployment. The separate
**Edit environment variables** tool can deploy changes immediately.
**Add template** creates a stopped service in the selected environment.

In the Pro **Agent Workbench**, choose **Plan Changes**, select a target
and review the plan. **Approve & Execute** applies that plan once. The
server rechecks the scope, revision and configuration. If a check fails,
review a fresh plan. Check the service for partial changes before retrying.

## Storage

Mount a persistent, private directory at `SWITCHYARD_AGENT_SESSIONS_DIR`.
Use a filesystem with exclusive file creation and atomic rename. The dashboard
uses mode `0700` for directories and `0600` for files. By default it
uses `agent-sessions` beside `SWITCHYARD_AGENT_KEY_FILE`, or
`~/.switchyard/agent-sessions` when that path is unset. The dashboard encrypts
session content using `SWITCHYARD_SESSION_SECRET`. Rotating the secret or
upgrading from the earlier redaction policy leaves old files in place and
starts a separate session history.

Open **Chat history → Your action receipts** for up to 100 recent decisions
across projects, filtered to the current scope and access. Tool receipts
record the actor, time, project, optional environment, tool, decision and
request outcome. They omit chat text, arguments and results. For details,
open **Request details** in the conversation. **Check a request** uses
a request ID from that chat. Deleting a chat removes pending reviews and
keeps receipts.

Receipt storage is best effort. A write failure logs a warning. The session
journal controls execution. A dispatched request alone cannot prove that
the service recovered. On older servers without a stable user ID, storage
is limited to the authenticated session.

Writers lock each session and save the approval decision before dispatch.
After a crash, a remaining `.json.lock` blocks further writes. Stop all writers
and verify the outcome in Dokploy before removing a stale lock. Damaged
records are omitted from lists and cannot be updated or executed.
