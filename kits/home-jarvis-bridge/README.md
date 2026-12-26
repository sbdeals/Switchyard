# Home Jarvis Bridge

Control plugs and lights, schedule routines and check Plex from one private dashboard. A Node.js process serves the web UI, parses commands, checks permissions, runs the scheduler and owns the adapters and audit log.

## Local simulation quickstart

Use Node.js 20.19+ and a random API token from your password manager. In this directory, run the following in Bash. Paste the token at the prompt and press Enter.

```bash
npm ci
read -rs -p 'API token ' API_TOKEN
export API_TOKEN
npm start
```

Once dependencies are installed, `npm start` launches the simulation. Open [the control panel](http://127.0.0.1:3002) and enter the same token. The dashboard keeps it in memory until sign-out or reload. All styles, icons and scripts ship with the bridge.

1. Click **Turn on coffee plug**. The card changes to ON and the audit shows a simulated MQTT publish.
2. Click **Schedule coffee plug at 9am**. The routine stays disabled until you approve the exact change.
3. Enter `turn on porch light` and choose **Deny**. The device stays off. Check the decision in the audit stream.

No broker, AI server, API keys or hardware are needed for these steps. To keep the state and audit history across restarts, use `STATE_FILE=.data/state.json npm start`.

## Command handling and permissions

The dashboard sends either a natural-language request or a structured control operation to the same policy engine. The language parser uses local rules by default. A configured model receives the command and a device and routine catalog. Zod checks every proposed action against a strict schema, and the bridge resolves IDs against its own registry. Only the server can decide whether a request requires approval.

| Command or action | Behavior |
| --- | --- |
| `list devices`, `what's playing on Plex?` | Read current devices or active media sessions. |
| `check repo status`, `find contact for Alex` | Read only the configured local context. |
| `turn on the coffee plug`, `switch desk plug off` | Dispatch immediately for a non-sensitive device. |
| `turn on porch light` | Wait for approval because the porch light has `requiresApproval` enabled. |
| `turn off desk plug at 6pm`, `enable coffee warmup` | Queue a schedule change. Creation, editing, enabling and disabling require approval. |
| `run coffee warmup`, `run night shutdown` | Run manually, even if disabled. Multi-device actions and sensitive targets require approval. |

With live controls configured, an immediate power action understood only by the model also requires approval. The bridge rejects model actions that conflict with a locally recognized power command, read or schedule.

A pending action has no hardware or schedule effect. Approving consumes it once, rechecks the action and rejects stale routine revisions. Denying discards it. If dispatch fails, inspect the audit and device before submitting another command. All holders of the API token can also approve actions. Use a private network and HTTPS.

Approving an enabled schedule authorizes its recurring actions. The scheduler checks every ten seconds in the process time zone and claims each due minute before dispatch. It does not replay missed minutes. Five-field cron accepts lists, ranges, steps, three-letter month and weekday names and Sunday as 0 or 7. When both day fields are restricted, either can match. The starter routines **9:00 AM Coffee Warmup** (`0 9 * * *`) and **11:00 PM Night Shutdown** (`0 23 * * *`) start disabled.

## Environment

| Variable | Default and behavior |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `3002`. The container listens on all interfaces. |
| `API_TOKEN` | Required in all environments. Use a long, random printable ASCII token without whitespace. The server never prints it. |
| `SIMULATION_MODE` | `true` forces simulated MQTT, Home Assistant and Plex. Otherwise each unconfigured adapter simulates independently. |
| `MOSQUITTO_URL` | Optional broker URI, for example `mqtt://mosquitto:1883`. Use an authenticated broker for real devices. |
| `HA_URL`, `HA_TOKEN` | Home Assistant origin and long-lived access token. Supply both together. |
| `PLEX_URL`, `PLEX_TOKEN` | Plex origin and token for `/status/sessions`. Supply both together. |
| `TZ` | Host time zone locally, `UTC` in Compose by default. Use an IANA name such as `America/New_York`. |
| `STATE_FILE` | Unset keeps everything in memory. Set a writable path to persist devices, schedules, pending approvals and a separate append-only audit. |
| `DEVICES_FILE` | Optional JSON array of device overrides and additions for a new state store. |
| `REPO_CONTEXT_PATH` | Optional trusted Git repository root containing a `.git` directory. Requires Git on PATH. |
| `CONTACTS_FILE` | Optional local JSON contacts file, up to 1 MiB. |
| `SWITCHYARD_AI_BASE_URL` | Unset uses local rules. Use an Ollama root or `/api/chat`, or an OpenAI-compatible URL ending in `/v1` or `/v1/chat/completions`. |
| `SWITCHYARD_AI_PROVIDER` | Optional `openai` selects the OpenAI-compatible API for a root URL. |
| `SWITCHYARD_AI_MODEL` | `llama3.1:8b` |
| `SWITCHYARD_AI_API_KEY` | Optional bearer key for the model. |
| `LOCAL_AI_ONLY` | `true`. Public model destinations fail validation. Only the exact value `false` disables this privacy guard. |
| `AI_FALLBACK` | `false`. Set `true` to parse locally after inference or JSON decoding failure. Schema-invalid tool actions are rejected. |

For an Ollama server on a Mac mini, set its private address, for example `SWITCHYARD_AI_BASE_URL=http://192.168.1.20:11434`. Loopback, RFC1918, Tailscale addresses in `100.64.0.0/10`, single-label service names and `host.docker.internal` are supported. The bridge checks the resolved address on connection and refuses redirects. Simulation controls hardware and media adapters only. A configured model still receives commands.

## Devices, storage and context

| Device ID | Default control |
| --- | --- |
| `coffee_plug` | Tasmota `cmnd/coffee_plug/POWER`, status `stat/coffee_plug/POWER` |
| `living_room_lamp` | Zigbee2MQTT `zigbee2mqtt/living_room_lamp/set`, JSON state on `zigbee2mqtt/living_room_lamp` |
| `desk_plug` | MQTT `home/desk_plug/set`, status `home/desk_plug/state` |
| `porch_light` | Home Assistant REST for `light.porch_light`, approval required |
| `media_server` | Read-only Plex sessions |

MQTT publishes use QoS 0 without retention. A disconnected broker fails the command. Device state reflects the last dispatch or MQTT report and cannot confirm physical operation. Check all topics, entity IDs, time zone and approval settings before connecting hardware.

For a different Tasmota plug, point `DEVICES_FILE` to a JSON file like this before creating the store.

```json
[
  {
    "id": "coffee_plug",
    "mqttTopic": "cmnd/kitchen/POWER",
    "requiresApproval": true,
    "metadata": {"format":"tasmota","statusTopic":"stat/kitchen/POWER"}
  }
]
```

Use `tasmota`, `zigbee2mqtt` or `ha` as the MQTT format. For REST devices use `protocol: "ha"` and a `light.*` or `switch.*` entity. See [the device schema and starter registry](src/model.ts) for full records.

Changing the effective broker, Home Assistant endpoint or time zone clears pending approvals and disables schedules on restart. This includes switching from simulated to live controls. Review and approve schedules again after such a change.

Run one bridge per state file. It replaces the JSON snapshot atomically and appends audit entries to `<STATE_FILE>.audit.jsonl`. Protect and back up both files. New audit entries omit raw commands and contact queries. Pending approvals retain their command for review. Keep secrets out of commands, device names and topics. Monitor disk space and archive the log with the service stopped.

Devices and contacts files are limited to 1 MiB each. Snapshots are limited to 8 MiB. The bridge caps routines and pending approvals at 500 each, queued operations at 64 and the in-memory audit at 1,000 events. A routine supports up to 32 actions, including the starter shutdown routine. Use unique device targets and concrete MQTT topics without wildcards or control characters. Device metadata accepts only `format` and `statusTopic`.

Use dedicated, private directories for all file paths. The bridge rejects parent traversal and symlinks, including in parent directories. Use a trusted MQTT broker and DNS. The bridge checks every address returned for the broker on each connection and rejects metadata and link-local addresses. Prefer `mqtts://` for real hardware.

Repository status uses fixed Git arguments to read the branch, short status and five recent commits. Use a trusted ordinary checkout. Linked worktrees with a `.git` file, external Git storage, local filter drivers and configuration includes are unsupported. Contacts use an array such as `[{"name":"Alex Moon","email":"alex@example.test","phone":"555-0100"}]`. Lookup matches names and returns at most 20 entries. Commands cannot select paths. In containers, mount each context read-only and configure its in-container path.

Configure only trusted Home Assistant and Plex servers. Both adapters accept public and private HTTP(S) destinations, block metadata and link-local addresses, reject redirects and enforce a five-second timeout. Use HTTPS outside an isolated network. HTTP replies, including model replies, are limited to 1 MiB. Model requests time out after 30 seconds.

## HTTP API

`GET /health` returns only `{"ok":true}` on success. Authenticated `GET /api/status` reports the time zone, AI mode and adapter modes. All `/api` requests need exactly one credential, `Authorization: Bearer <API_TOKEN>` or `X-API-Key: <API_TOKEN>`. Export your token in another shell to try the following commands.

```sh
base=http://127.0.0.1:3002/api
curl -fsS "$base/command" -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' -d '{"command":"turn on the coffee plug at 9am"}'
curl -fsS "$base/approvals" -H "Authorization: Bearer $API_TOKEN"
```

Send uncompressed JSON. Commands are limited to 8 KiB, routines to 16 KiB and toggles to 2 KiB. Manual runs and approval decisions accept an empty request or `{}` within 1 KiB.

An executed command returns HTTP 200 with a message and result. HTTP 202 with `status: "pending_approval"` includes the proposed action, summary and approval ID. Review that summary before approving.

| Method and path | Operation |
| --- | --- |
| `POST /api/command` | Send a JSON `command` string. |
| `GET /api/devices`, `GET /api/routines` | List devices or schedules. |
| `POST /api/devices/:id/toggle` | Send `{"state":"on"}` or `{"state":"off"}`. |
| `POST /api/routines` | Submit a schedule such as the example below. Include `routineId` to edit. |
| `POST /api/routines/:id/toggle` | Send `{"enabled":true}` or `{"enabled":false}`. |
| `POST /api/routines/:id/run` | Request a manual run. |
| `GET /api/approvals` | List pending decisions. |
| `POST /api/approvals/:id/approve`, `POST /api/approvals/:id/deny` | Resolve one pending action. |
| `GET /api/plex` | Fetch active sessions. |
| `GET /api/audit` | Newest first. Optional `limit` defaults to 100 with a maximum of 500. Use `before=<entry-id>` for older entries. |

```json
{
  "name": "Weekday desk shutdown",
  "cron": "0 18 * * MON-FRI",
  "enabled": true,
  "actions": [{"action":"toggle_device","deviceId":"desk_plug","state":"off"}]
}
```

## Docker Compose

Generate a token once, then start the bridge, Mosquitto and Home Assistant.

```sh
mkdir -p .data
if [ ! -s .data/compose.env ]; then
  (umask 077 && printf 'API_TOKEN=%s\n' "$(openssl rand -hex 32)" > .data/compose.env)
fi
docker compose --env-file .data/compose.env up -d --build
```

Open [the dashboard](http://127.0.0.1:3002) and use the saved token. Compose connects to a real, isolated broker. Its anonymous listener is available only on the internal device network. Keep its port private. Use an existing authenticated broker by setting `MOSQUITTO_URL`. The state volume survives restarts.

- Complete [Home Assistant setup](http://127.0.0.1:8123), configure the entity and create a long-lived token. Save `HA_URL=http://home-assistant:8123` and `HA_TOKEN` together in the environment file.
- Start the optional Plex service with `docker compose --env-file .data/compose.env --profile plex up -d plex`. Configure [Plex](http://127.0.0.1:32400/web), populate its media volume or mount your library read-only at `/data`, then set `PLEX_URL=http://plex:32400` and `PLEX_TOKEN`. The optional `PLEX_CLAIM` value is for initial server setup.
- Start Ollama with `docker compose --env-file .data/compose.env --profile ollama up -d ollama`. Run `docker compose --env-file .data/compose.env --profile ollama exec ollama ollama pull llama3.1:8b` while connected or prepopulate the model volume. Set `SWITCHYARD_AI_BASE_URL=http://ollama:11434`.
- After changing the environment file, run `docker compose --env-file .data/compose.env up -d bridge`. Verify modes in the dashboard or at `/api/status`. To stop everything while retaining volumes, run `docker compose --env-file .data/compose.env --profile '*' down`.

## Switchyard

1. Set `APP_IMAGE` to a tagged image path in your registry. From this folder run `docker build -t "$APP_IMAGE" . && docker push "$APP_IMAGE"`.
2. In Switchyard builds supporting Blueprint v1, import [switchyard.blueprint.yaml](switchyard.blueprint.yaml). Set the image and time zone. Review the bridge, state volume, generated API token and Ollama connection. The Blueprint starts in simulation and accepts optional existing MQTT, Home Assistant and Plex endpoints.
3. Deploy to your environment, pull the chosen model inside Ollama and route port 3002 privately over HTTPS. Retrieve `API_TOKEN` from Variables, check `/health` and try a simulated command. When the device settings are verified, set `SIMULATION_MODE=false` and redeploy. Approve live schedules separately.
4. Without Blueprint import, create a Docker application from the published image. Mount persistent storage at `/app/.data` writable by the container's `node` user. Set `STATE_FILE=/app/.data/state.json`, a random `API_TOKEN`, `TZ` and your adapter variables. Wire an existing AI node by supplying its private URL and model in Variables.

## Verification

Run `npm run typecheck && npm run build && npm test` after installation. The tests require Git and run against temporary files, loopback HTTP servers, a test MQTT broker and simulations. Start the compiled app with `node dist/main.js`.
