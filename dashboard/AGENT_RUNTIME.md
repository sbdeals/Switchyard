# Agent Workbench

Open **More tools → Agent Workbench** in Workspace. The built-in analyzer needs a live
Dokploy session and works without a model. Each turn tries only the selected
driver. If it fails, times out or returns an invalid reply, the turn is labeled
**Built-in analyzer**. A failed availability check does not disable later calls.

The selected driver can receive the redacted question, structured findings,
service names, status, variable names and presence, dependency links and error
counts. Log text stays out of driver prompts. Keep credentials out of prompts
and service names. Unlabeled secrets can look like ordinary text.

Graph reads omit logs by default. Diagnostics request sanitized excerpts for
up to six local services, each limited to 40 lines and 4 KiB. Treat service
metadata and logs as untrusted data. Large graphs may require selecting one
environment.

## Optional model endpoints

Set these on the **dashboard server** and restart it. Each configured model is
available to owners, admins and editors for authorized projects. Read-only
users can use the built-in analyzer. Approving a change requires edit access.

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

Set `SWITCHYARD_AGENT_CLI_USER_ID` to the owner's Dokploy user ID and
`SWITCHYARD_AGENT_CLI_DIR` to an absolute operator-controlled directory. Install
only the launchers this user wants, named `codex`, `claude` or `gemini`.
Only that authenticated user can probe or invoke these launchers.
Use a native account and CLI version that permit the requested headless use.
Verify the launcher first with `--version`, then a harmless test prompt.

Each launcher must forward argv and stdin unchanged to its isolated CLI and
return only the CLI's JSON output on stdout. Provide an unprivileged runner
with a dedicated, natively signed-in profile, no Docker socket, dashboard
credentials, hooks, plugins, MCP servers or repository access. Disable tools
and restrict network access to the selected provider. For Gemini, also pass
through the generated `deny-all.toml` policy in the working directory.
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

Choose **Plan Changes** and select a target. A deploy uses the service's current
configuration. A restart stops the service and starts it again. Variable changes
save a reference to an existing project or environment variable and require a
separate deployment. Applying a blueprint provisions a versioned Dokploy catalog
template in a selected environment and leaves it stopped.

Only explicit user choices can stage a change. **Approve & Execute** consumes
one approval. Approvals expire after 15 minutes. The server rechecks the action,
scope, graph revision and configuration before dispatch. Review a fresh plan
if those checks fail. Switching drivers preserves pending items in the
workbench. The new driver receives structured findings and decision summaries.
If execution fails or remains unconfirmed, check the actual service state
before proposing another change. Part of the operation may have succeeded.

## Storage

Mount a persistent, private directory at `SWITCHYARD_AGENT_SESSIONS_DIR`.
Use a filesystem with exclusive file creation and atomic rename. The dashboard
uses mode `0700` for directories and `0600` for files. By default it
uses `agent-sessions` beside `SWITCHYARD_AGENT_KEY_FILE`, or
`~/.switchyard/agent-sessions` when that path is unset. The dashboard encrypts
session content using `SWITCHYARD_SESSION_SECRET`. Rotating the secret or
upgrading from the earlier redaction policy leaves old files in place and
starts a separate session history.

Writers lock each session and save the approval decision before dispatch.
After a crash, a remaining `.json.lock` blocks further writes. Stop all writers
and verify the outcome in Dokploy before removing a stale lock. Damaged
records are omitted from lists and cannot be updated or executed.
