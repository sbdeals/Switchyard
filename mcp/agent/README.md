# Agent stdio bridge

Use this [bridge](bridge.mjs) for clients that only support standard input and output. It forwards MCP messages to the dashboard at `/api/agent/mcp` with the key and permissions you chose in **Agent → Settings → Other assistants**. Clients with HTTP support can [connect directly](../../docs/agent/other-assistants.md).

Use Node.js 20 or newer. With the Switchyard CLI installed, set the command to `switchyard mcp agent`. Supply `SWITCHYARD_KEY` through the client's secret store or a private environment variable. A client that passes the environment to its child process can use the following entry.

```json
{
  "mcpServers": {
    "switchyard-agent": {
      "command": "switchyard",
      "args": ["mcp", "agent"],
      "env": {
        "SWITCHYARD_URL": "http://localhost:3001"
      }
    }
  }
}
```

Add only the new entry to an existing file. Preserve tool filters and approval settings. If your client needs the key in a local settings file, restrict access to that file and keep it out of version control.

For the separate MCP package, use the `switchyard-agent-mcp` command with no arguments. To run the standalone script with no package installed, use `node` and the absolute path to `bridge.mjs` as its only argument. All three commands run the same bridge.

To build a local package from this checkout, run `npm ci` and `npm pack` in the `cli` or `mcp` directory. Install the resulting archive in a directory of your choice with `npm install --prefix PATH_TO_DIRECTORY PATH_TO_ARCHIVE`. The command is in `node_modules/.bin` under that directory.

The dashboard checks the key on every request. Read-only access limits discovery and calls to inspection tools. Kit tools appear as those kits become ready and only within the allowed projects. Personal files, scheduled tasks and local coding helpers stay with the built-in Agent. The bridge never switches to the credentials of the separate `switchyard-mcp` service connection.

Set `SWITCHYARD_URL` to the dashboard origin without a path. The default is `http://localhost:3001`. For remote use, choose HTTPS or a local SSH tunnel. The bridge rejects redirects and never retries a request. If the connection breaks while a tool is running, check **Agent → Activity** before retrying.

From the repository root, run the tests with `node --test mcp/agent/bridge.test.mjs`.
