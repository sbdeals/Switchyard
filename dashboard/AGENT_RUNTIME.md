# Agent Workbench

Open **Agent** in a project workspace. The built-in analyzer works offline with
every driver selection. An unavailable CLI, failed login, invalid reply or
timeout falls back to that analyzer for the turn. Check the turn's source to
see which ran. Switchyard never retries the prompt on a different provider.

## Optional model endpoints

Set these on the **dashboard server** and restart it. Each configured model is
available to authenticated users for their own authorized projects.

| Driver | Example settings | Probe and chat paths |
| --- | --- | --- |
| Local Ollama | `SWITCHYARD_OLLAMA_URL=http://127.0.0.1:11434`, `SWITCHYARD_OLLAMA_MODEL=llama3.2` | `/api/tags`, `/api/chat` |
| OpenAI-Compatible | `SWITCHYARD_OPENAI_BASE_URL=http://127.0.0.1:1234/v1`, `SWITCHYARD_OPENAI_MODEL=local-model` | `/v1/models`, `/v1/chat/completions` |

Use a model already installed on the endpoint. Optional
`SWITCHYARD_OPENAI_API_KEY` is sent only to the configured OpenAI-compatible
server. Use HTTPS or an encrypted private connection for remote inference.
The dashboard accepts loopback, private IPv4 and Tailscale IP literals.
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

The chosen external driver receives a redacted question, structured history,
service names, status, variable names and presence, and dependency links.
Log text stays local. Keep private material out of prompts. Only the dashboard
can stage a structured action and only a human decision can dispatch it.

## Reviewing a plan

Choose **Plan Changes** and select a target. A deploy uses the service's current
configuration. A restart stops the service and starts it again. Variable changes
save a reference to an existing project or environment variable and require a
separate deployment. Applying a blueprint provisions a versioned Dokploy catalog
template in a selected environment and leaves it stopped.

Approvals expire after 15 minutes. The server rechecks the reviewed action,
scope, graph revision and configuration before dispatch. Review a fresh plan
if those checks fail. Switching drivers preserves pending items in the
workbench. The new driver receives structured findings and decision summaries.

## Storage

Run one dashboard writer. Session locks are in-process. Mount a persistent,
private directory at `SWITCHYARD_AGENT_SESSIONS_DIR`. By default the dashboard
uses `agent-sessions` beside `SWITCHYARD_AGENT_KEY_FILE`, or
`~/.switchyard/agent-sessions` when the key file path is unset. Session files
use the dashboard's `SWITCHYARD_SESSION_SECRET` for encryption. Rotating that
secret makes previous files unreadable. After an interrupted approval, check
the actual deployment state before proposing another operation.
