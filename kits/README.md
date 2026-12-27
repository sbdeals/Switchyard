# Switchyard App Kits

Each folder is a standalone Node.js 20.19+ application with a built-in web dashboard, a typed API, a lockfile, tests, a Docker image recipe, Compose and a Switchyard v1 Blueprint. You can copy either folder out of this repository.

Before starting a kit, generate a random API token in your password manager. In Bash, run `read -rs API_TOKEN && export API_TOKEN`, paste the token and press Enter. Use a different token for each kit.

| Kit | Try it from the repository root | Open |
| --- | --- | --- |
| [SMB Inbound Document Tracker](inbound-doc-tracker/README.md) | `cd kits/inbound-doc-tracker && npm ci && npm start` | [Document pipeline](http://127.0.0.1:3001) |
| [Home Jarvis Bridge](home-jarvis-bridge/README.md) | `cd kits/home-jarvis-bridge && npm ci && npm start` | [Home controls](http://127.0.0.1:3002) |

Enter the same token in the dashboard. Reloading the page signs you out. By default both apps bind to loopback, use in-memory storage and parse input locally. Choose **Simulate Inbound Email** in the tracker, or **Schedule coffee plug at 9am** in Jarvis to see the approval flow. No AI server, external account or hardware is needed. All frontend code, icons and styles ship with the server.

## Docker Compose

From the chosen kit directory, generate local credentials once in a private, ignored file. The tracker needs both values. Jarvis uses only `API_TOKEN`.

```sh
mkdir -p .data
if [ ! -s .data/compose.env ]; then
  (umask 077 && {
    printf 'API_TOKEN=%s\n' "$(openssl rand -hex 32)"
    printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  } > .data/compose.env)
fi
docker compose --env-file .data/compose.env up -d --build
```

Use the saved `API_TOKEN` at the same URL as above. Reuse the file when restarting. The tracker includes PostgreSQL. Jarvis starts Mosquitto on an isolated network and Home Assistant on [port 8123](http://127.0.0.1:8123). See the individual guides for Ollama, Plex, external adapters, credentials, storage and Switchyard deployment.

For an air-gapped installation, build and transfer the app and dependency images in advance. The bundled parsers work offline. Include local model weights if you enable inference.

## Verify a kit

Run `npm ci && npm run typecheck && npm run build && npm test` in the kit directory. The compiled entry point is `node dist/main.js`. Set `API_TOKEN` in every environment. The public `/health` endpoint returns only `{"ok":true}` on success. All `/api/` requests require authentication, including `/api/status` for mode and service details.
