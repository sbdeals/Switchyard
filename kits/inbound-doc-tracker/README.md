# SMB Inbound Document Tracker

Receive forwarded emails and uploads, identify missing paperwork, and follow a document from receipt through operator review. A single Node.js process serves the dashboard, runs the classifier and checks for stalled work.

## Local quickstart

Use Node.js 20.19+ and a random API token from your password manager. In this directory, run the following in Bash. Paste the token at the prompt and press Enter.

```bash
npm ci
read -rs -p 'API token ' API_TOKEN
export API_TOKEN
npm start
```

Open [the pipeline](http://127.0.0.1:3001) and enter the same token. Choose **Simulate Inbound Email** and send the 1099 sample. Open the timeline to see the missing tax year and identifier, acknowledge the alert, then send a complete W-2 and mark it completed. Repeating a sample opens the existing record. **Manual Upload** accepts files up to 10 MiB.

The dashboard keeps the token in memory and polls every five seconds. Sign out or reload the page to clear it. With no database configured, stopping the process clears every document and alert.

## How it works

1. The HTTP layer authenticates the request and bounds the body. Intake validates JSON and base64, rejects paths and sanitizes filenames, and hashes the normalized email or decoded upload with SHA-256. A matching content hash or `Idempotency-Key` returns the existing record. Use a fresh key for new content.
2. The store saves the payload and a `received` event together. The worker claims the document, records `classifying` and runs local inference or the rule-based parser. A complete result enters `in_review`. Missing fields produce `missing_info` and an alert. Unavailable inference or invalid fields produce `error` when fallback is disabled.
3. Operators can move documents between review and missing information, complete either stage, or retry missing and failed items. Retry reprocesses the original payload. Each change adds a timestamped event and resolves alerts for the prior stage. Completed documents are final.
4. Every minute the worker recovers interrupted work and checks the SLA. It flags stalled intake, classification and review, along with missing or failed items. Acknowledgement suppresses repeat notifications for that stage. Failed deliveries become eligible for retry after one minute.

`MemoryStore` and `PostgresStore` implement the same `DocumentStore` interface. PostgreSQL creates `documents`, `document_events` and `alerts` at startup. The database role needs schema creation privileges. Unique keys protect concurrent intake and row locks serialize transitions. **Use one tracker process per database** so that recovery can safely reclaim interrupted jobs. Back up the database and protect its volume, including the original attachments.

The memory store has a 128 MiB accounting budget for records, history and space reserved for pending classification. When full it returns 507. Use PostgreSQL for durable workloads. Alerts and lifecycle events omit model-generated details. The authenticated document detail retains the extracted fields.

### Classification and privacy

The parser recognizes W-2, 1099, invoice, bank statement, contract and engagement letter text and returns `Other` for unknown types. It extracts client, requested action, missing items, confidence and summary. For predictable results, include labeled lines such as `Client: Birch Studio`, `Tax year: 2025`, `SSN last 4: 1234`, `Amount: $100`, `Due date: 2026-02-05` or `Signed by: Riley`. Classification uses subject, filenames, sender and up to 32,768 characters of message and UTF-8 attachment text. Binary PDFs and images are retained without OCR. Include their relevant details in the message or upload notes. Review extracted fields before completing a document.

A configured model receives this document context. The default privacy guard allows loopback, RFC1918, Tailscale addresses in `100.64.0.0/10`, single-label service names and `host.docker.internal`. DNS results are checked on connection. Public model URLs fail at startup, and redirects and link-local targets are refused. Use a private IP for a Mac mini or Tailscale peer with a dotted DNS name. Disabling the guard can send client data to an external service.

## Environment

| Variable | Default and behavior |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `3001`. The container listens on all interfaces. |
| `API_TOKEN` | Required in all environments. Use a long, random printable ASCII token without whitespace. The server never prints it. |
| `DATABASE_URL` | PostgreSQL connection URI. Unset selects memory. |
| `STORAGE_MODE` | Set `memory` to ignore the URI, or `postgres` to require one. |
| `WEBHOOK_SECRET` | Optional additional HMAC check for incoming email. |
| `SLA_STALLED_MINUTES` | `60` minutes in the current stage. Zero flags eligible records on the next sweep. |
| `ALERT_WEBHOOK_URL` | Optional HTTP(S) destination. Delivery rejects redirects and link-local or metadata addresses. |
| `ALERT_WEBHOOK_SECRET` | Optional HMAC key for outgoing alerts. Use a separate value from the intake key. |
| `SWITCHYARD_AI_BASE_URL` | Unset uses rules. Ollama accepts a root URL or `/api/chat`. For OpenAI-compatible servers, use `/v1` or `/v1/chat/completions`. |
| `SWITCHYARD_AI_PROVIDER` | Optional `openai` selects the OpenAI-compatible API for a root URL. |
| `SWITCHYARD_AI_MODEL` | `llama3.1:8b` |
| `SWITCHYARD_AI_API_KEY` | Optional bearer key for the inference server. |
| `LOCAL_AI_ONLY` | `true`. Only the exact value `false` disables the private destination check. |
| `AI_FALLBACK` | `false`. Set `true` to use rules on inference errors, timeouts or invalid model output. |

Configure only trusted alert receivers. Webhook requests accept public and private HTTP(S) destinations, block metadata and link-local addresses, reject redirects and enforce a five-second timeout. Use HTTPS outside an isolated network. HTTP replies, including model replies, are limited to 1 MiB. Model requests time out after 30 seconds.

## HTTP API

`GET /health` checks storage and returns only `{"ok":true}` on success. Authenticated `GET /api/status` reports storage and AI modes, queue depth and active alerts. All API requests require exactly one credential, `Authorization: Bearer <API_TOKEN>` or `X-API-Key: <API_TOKEN>`. Keep access private. The token grants full document and operator access.

For a local test, set the same `API_TOKEN` in another shell using the hidden prompt above.

```sh
base=http://127.0.0.1:3001/api
curl -fsS "$base/webhooks/email" -H "Authorization: Bearer $API_TOKEN" \
  -H 'Idempotency-Key: mail-0042' -H 'Content-Type: application/json' \
  -d '{"sender":"Sam <sam@example.test>","subject":"Invoice","body":"Client: Elm Studio","attachments":[{"filename":"invoice.txt","content":"Amount: $240\nDue date: 2026-03-20"}]}'

curl -fsS "$base/documents" -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"filename":"contract.txt","clientName":"Elm Studio","contentBase64":"Q29udHJhY3Q="}'
```

Email accepts a sender, subject, optional body and up to 32 attachments. An attachment has a filename and optional `size`, `contentType` and either plain `content` or `contentBase64`. Uploads require `filename` and `contentBase64` and accept optional `subject`, `clientName`, `body`, `contentType` and `size`. Use canonical padded base64. Use a single filename without directories, drive letters, control characters or Windows device names. Send uncompressed JSON. Multipart bodies are rejected. The limits are 10 MiB combined decoded files and 15 MiB JSON. Simulation, status updates and actions without arguments have a 1 KiB limit. Actions without arguments accept an empty request or `{}`. The tracker reserves up to 32 MiB across concurrent request bodies and returns 503 when busy. New intake returns HTTP 202 with `{document, deduplicated: false}`. Duplicates return HTTP 200 with `deduplicated: true`.

When `WEBHOOK_SECRET` is set, include `X-Webhook-Signature: sha256=<lowercase hex>` on email requests in addition to the API token. Compute HMAC-SHA256 over the **exact request body bytes** using the secret as UTF-8. The same header and algorithm apply to signed alert POSTs using `ALERT_WEBHOOK_SECRET`. An alert contains only `id`, `documentId`, `kind` and `createdAt`. Deduplicate retries by alert ID and return a 2xx response.

| Method and path | Operation |
| --- | --- |
| `GET /api/documents` | Combine `status`, `client`, `alertOnly=true` and `q` filters. |
| `GET /api/documents/:id` | Document, ordered events and linked alerts. Use `?metadataOnly=true` to omit file contents. |
| `POST /api/documents/:id/retry` | Requeue an error or missing-information document. |
| `PATCH /api/documents/:id/status` | Send `{"status":"completed"}`, `in_review` or `missing_info`. Invalid transitions return 409. |
| `GET /api/alerts` | List alerts including acknowledgements and resolutions. |
| `POST /api/alerts/:id/acknowledge` | Acknowledge an alert. |
| `POST /api/alerts/sweep` | Run the SLA and delivery checks now. |
| `GET /api/stats` | Pipeline, queue, alert counts and mean classification time in milliseconds. |
| `POST /api/simulate/email` | Send `{"type":"1099"}`, `W-2`, `Invoice` or `Engagement Letter`. |

## Docker Compose

Generate the secrets once and reuse them. PostgreSQL initializes its password the first time the volume is created. Use hex for a URI-safe password.

```sh
mkdir -p .data
if [ ! -s .data/compose.env ]; then
  (umask 077 && {
    printf 'API_TOKEN=%s\n' "$(openssl rand -hex 32)"
    printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  } > .data/compose.env)
fi
docker compose --env-file .data/compose.env up -d --build
curl -fsS http://127.0.0.1:3001/health
```

Allow PostgreSQL to become healthy before checking the app. Sign in using the token in `.data/compose.env`. The default stack runs the parser with PostgreSQL and publishes only the loopback app port. To add Ollama, pull the model while connected or prepopulate the model volume.

```sh
docker compose --env-file .data/compose.env --profile ollama up -d ollama
docker compose --env-file .data/compose.env --profile ollama exec ollama ollama pull llama3.1:8b
SWITCHYARD_AI_BASE_URL=http://ollama:11434 docker compose --env-file .data/compose.env --profile ollama up -d
```

Save the URL in the environment file for subsequent runs. Use `docker compose --env-file .data/compose.env --profile ollama down` to stop the stack and preserve its volumes.

## Switchyard

1. Build this folder and push the image to a registry reachable by your deployment host. For example, set `APP_IMAGE` to your tagged registry path and run `docker build -t "$APP_IMAGE" . && docker push "$APP_IMAGE"`.
2. In a Switchyard build with Blueprint v1 support, import [switchyard.blueprint.yaml](switchyard.blueprint.yaml), supply `APP_IMAGE`, choose the model and optionally enter an alert URL. Preview the PostgreSQL, Ollama and tracker resources. The Blueprint generates the API token and both signing keys. The deployed tracker joins `dokploy-network`.
3. Deploy to the intended environment. Run `ollama pull llama3.1:8b` or pull your chosen model in the Ollama container. The Blueprint enables rule-based fallback while the model is unavailable. Route the tracker privately over HTTPS to port 3001. Check `/health`, retrieve secrets from Variables and configure the sender and receiver.
4. For Switchyard versions without Blueprint import, deploy the published image as a Docker application, provision PostgreSQL, set `DATABASE_URL` and a random `API_TOKEN` in Variables and route port 3001 privately. To connect an existing AI node, set its private base URL and model in Variables and redeploy.

## Verification

Run `npm run typecheck && npm run build && npm test` after installing. The default tests use ephemeral HTTP servers and memory storage. To exercise PostgreSQL, run `TEST_DATABASE_URL=postgresql://user:password@localhost/test_db npm test` against a test database with permission to create and drop test schemas. Run the compiled server with `node dist/main.js`.
