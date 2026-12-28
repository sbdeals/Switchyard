# Agent stdio bridge

Use this [bridge](bridge.mjs) for clients that only support standard input and output. It forwards MCP messages to the dashboard at `/api/agent/mcp` with the key and permissions you chose in **Agent → Settings → Other assistants**. Clients with HTTP support can [connect directly](../../docs/agent/other-assistants.md).

Save `bridge.mjs` on the client computer. Configure your client to launch it with Node.js 20 or newer and supply the key through a private environment variable or the client's secret store. Use an absolute path to the file.

```json
{
  "mcpServers": {
    "switchyard": {
      "command": "node",
      "args": ["/absolute/path/to/bridge.mjs"],
      "env": {
        "SWITCHYARD_KEY": "swy_…",
        "SWITCHYARD_URL": "http://localhost:3001"
      }
    }
  }
}
```

Add only the new entry to an existing file. Preserve tool filters and approval settings. If your client needs the key in a local settings file, restrict access to that file and keep it out of version control.

Set `SWITCHYARD_URL` to the dashboard origin without a path. The default is `http://localhost:3001`. For remote use, choose HTTPS or a local SSH tunnel. The bridge rejects redirects and never retries a request. If the connection breaks while a tool is running, check **Agent → Activity** before retrying.

From the repository root, run the tests with `node --test mcp/agent/bridge.test.mjs`.
