# Link a computer for compute

For persistent pairing, automatic backup and recovery, open [Linked computers](linked-computers.md). This guide covers the temporary model worker in dashboard settings.

Use two trusted computers with Node.js 22 or newer. Run this from the Switchyard checkout on the dashboard host. Replace `macmini` with an existing OpenSSH alias that already works without prompts and has a verified host key.

```sh
node scripts/link-computer.mjs macmini --name "Mac mini" --slots 2
```

1. Keep the terminal open. Copy the entire line in the form `49321.<code>`. It works once for five minutes. Keep it out of logs and screenshots.
2. In **Settings → Computer use → Linked computers**, choose **Link computer**, paste the line and click **Link**.
3. Select **Test connection** to check a split integer sort. Each slot accepts one job at a time. RAM totals describe the linked machines together. A single model still needs to fit on its own computer.

The helper runs the worker from memory over SSH and forwards only a loopback port. It leaves SSH settings unchanged and disables agent forwarding. Both computers need the same free port, by default 49321. Use `--port` with a value from 49152 through 65535 for another link. Keep the port private. The dashboard must be able to reach the host's loopback listener.

## Share an existing model

For a Mac with Node at `/opt/homebrew/bin/node` and an OpenAI-compatible model already listening on `127.0.0.1:49322`, use this command in place of the first one.

```sh
node scripts/link-computer.mjs macmini --homebrew --name "Mac mini" --slots 2 --model-port 49322 --model default
```

Omit `--homebrew` if Node is on the remote PATH. Use the exact model ID accepted by the server. For MLX LM this may be `default_model`. The worker advertises that ID and forwards text chat and function descriptions without upstream credentials. Choose **Use model** only if you want to share conversations, saved notes and tool results with that computer.

**Private mode** on the Brain page normally uses a model on this computer. To restrict inference to an already selected peer, turn on **Self-hosted only** in Settings. This pins the named pairing, blocks cloud calls and suspends cloud coding helpers. Switching it off leaves the selected brain in place. The owner must trust the model server and the SSH endpoints. This setting cannot inspect or enforce how an independently hosted model handles requests, and does not disable web access you separately granted to the assistant.

### Startup and limits

While the model port is closed, Settings shows **Waiting for model**. Other compute stays available. The worker checks only its configured loopback port without sending a prompt. **Use model** appears after the server starts listening and runs a separate tool selection test before saving your choice.

If the model server refuses a connection after the check, the worker tries again every 250 ms for up to five seconds. A server that remains unavailable returns HTTP 503 through the worker. Wait for it to finish loading before trying again. Once a connection succeeds, the worker sends the chat request only once, even after an HTTP error or a dropped connection. Cancellation stops pending attempts.

Chat accepts up to 1 MiB of JSON with text and function tools. Images and files are unsupported. Requested output limits must be between 1 and 32,768 tokens. Each chat has a 15-minute timeout. A full worker returns HTTP 429.

## Stop sharing

Pause to prevent new work. Choose **Unlink** while connected to revoke the token and cancel active requests. Press Ctrl+C in the helper terminal to close the tunnel and end the worker. If the connection drops, the worker exits on EOF or after a minute without a heartbeat. Unlink any stale entry before reusing the same port. Each new worker needs a fresh pairing.

For a local test or an existing trusted tunnel, run `node scripts/compute-peer.mjs --port 49321 --name "Local test"` on the sharing machine. It prints JSON. Join the local port, a dot and the `code` value to form the pairing line. The worker binds only to `127.0.0.1` and does not grant shell, desktop, or file access.
