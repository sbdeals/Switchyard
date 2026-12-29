# Connect an external assistant

As the owner, open **Agent → Settings → Other assistants**. Choose **Let another one in**, pick the client and give it a name you will recognize in **Agent → Activity**.

1. Choose **It may only look** for a first test. Limit access to the projects you want to share. Read access can include logs and content from connected kits.
2. Choose **Make its key**. Switchyard shows the key once. Keep it out of shared files, screenshots and version control.
3. Follow the instructions for your client below. For an existing connection, update only the address and Authorization header. Keep tool filters, approval rules and other client settings. If another server already uses the name `switchyard`, choose a distinct name for this connection.
4. Restart the client and ask “What is running on my Switchyard?” Check the connection and recent activity in Agent.

## Client settings

Use the address shown in Agent. The local default is `http://localhost:3001/api/agent/mcp` with an `Authorization` header containing `Bearer swy_…`. The dashboard supplies the actual key.

| Client | Where to add the connection |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/mcp) | Run the generated command for a new user-level server. The command contains your key, so protect terminal history. For an existing connection, edit the matching entry in `~/.claude.json`. |
| [Codex](https://developers.openai.com/codex/mcp/) | Add the TOML section to `~/.codex/config.toml`, or `config.toml` under your custom `CODEX_HOME`. Avoid duplicate sections. |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | Add the indicated server under `mcpServers` in `~/.gemini/settings.json`. Use a project folder you already trust. |
| Cursor | Add the indicated server under `mcpServers` in `~/.cursor/mcp.json`. |
| T3 Code | In **Settings → Tools**, enter the name, address and header. Mark the header value as secret. |
| Other clients | Choose Streamable HTTP or use the [Agent stdio bridge](../../mcp/agent/README.md). |

The JSON examples show an entire file for an empty configuration. In an existing file, merge just the new server. On Windows, the dashboard shows the default paths under `%USERPROFILE%`.

For a remote connection use HTTPS or an SSH tunnel. For example, run the following command on the client computer, substituting your account and server. Verify the host fingerprint and keep the tunnel open.

```sh
ssh -N -L 3001:127.0.0.1:3001 you@your-server
```

## Permissions and key rotation

Your client can ask for confirmation before calling a tool. Switchyard applies its own project limits and approval rules to requests that reach the server. Some actions need a separate decision in **Agent → Activity**. If the client times out, check the activity entry before trying again.

**Take its key back** revokes the key. **Make a new key** invalidates the previous one. Replace the old bearer token in your client and restart it. Review any custom policies you set up before this release. Generating a new key leaves those policies unchanged.

The built-in Agent can also delegate a coding job to a helper inside its own container. That separately approved job runs unattended under a dedicated user and can modify files in the shared workspace. It does not update your desktop client's configuration.
