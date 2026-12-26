# Reconciliation Bot

Review a bank statement alongside invoices and payouts in a local browser. The bot groups likely matches, flags exceptions and suggests journal lines. You decide what to approve. No bank credentials, paid API, external scripts or AI server are needed.

## Try a month in two minutes

Run from `kits/reconciliation-bot/` with Node.js 22.12+ and npm.

```sh
npm ci
npm run build
npm start
```

Or use Docker Compose. Create a password of at least 16 characters and keep it in your password manager. Export it in the shell that runs Compose, or save it as `BOT_PASSWORD` in a private, untracked `.env` file. For example, in Bash you can enter the password without putting it in shell history.

```bash
read -rs -p "Operator password " BOT_PASSWORD
export BOT_PASSWORD
docker compose up --build -d
docker compose ps
```

1. Open [the dashboard](http://127.0.0.1:8080/) and click **Load Sample SMB Month**. If prompted, sign in as `operator` with your password. Use a fresh workspace for this walkthrough. Loading the sample replaces all three sources.
2. Filter by **Fuzzy** and open `TX-003`. Market Square Pay settled $500.00 in sales, deducted $14.50 in fees and deposited $485.50. Review the explanation and suggested journal, add a note and **Approve**.
3. Filter by **Split** to see one deposit covering two Oak Library invoices and two partial payments covering a wedding cake. Check **Duplicate** for repeated repair charges and **Missing receipt** for the hardware purchase.
4. Choose **Resolve** when you've dealt with a discrepancy or **Ignore** to set it aside. **Reopen** returns a reviewed item to pending. These actions record decisions only. No money moves and the bot never posts to your accounting system.
5. Download the **CSV** or **JSON** audit report before starting another month. Importing data or changing the matching settings starts a new review batch. Previous decisions stay in the history, but the active source records are replaced.

## Bring your own data

Choose **Import data**. Drop, select or paste a UTF-8 CSV with a header row or a JSON array of objects per source. Use **Keep existing sources where input is blank** if you want to update just one ledger. Click **Reconcile**. See [bank.csv](examples/bank.csv), [invoices.csv](examples/invoices.csv) and [payouts.json](examples/payouts.json) for complete examples.

| Field | Meaning |
| --- | --- |
| `id` | Required. Use a stable transaction, invoice, order or payout ID. Quote long numeric IDs in JSON. |
| `date` | Required. Calendar date in `YYYY-MM-DD` format. |
| `amount` | Required. Signed US dollars with up to two decimal places. Use positive values for money in and negative for money out **on all three sources**. Zero and values over $1 billion in magnitude are rejected. |
| `vendor`, `description`, `ref` | Optional matching evidence. A shared invoice or settlement reference helps distinguish similar entries. |
| `fee` | Optional on positive gross payouts. Enter a nonnegative deduction smaller than the payout. Omit it for an already net amount. |

You can substitute integer `amountCents` and `feeCents` for dollar values. Use one unit per field. A source may contain up to 5,000 entries, 64 columns, 512 characters per field and 2 MiB of UTF-8 text. Keep account numbers and personal details out of imports and notes.

### How the bot decides

The HTTP service parses CSV and JSON into integer-cent records. The deterministic matcher compares bank movements to the other two ledgers. Same-day amount and reference matches qualify as exact. An explicit bank `ref` takes precedence over the memo and vendor. Separate multiple invoice references with commas or semicolons. Date drift, declared fees, amount tolerance and similar vendor or description text help identify fuzzy candidates. The defaults allow five days and 100 cents. An amount alone cannot establish a match.

The matcher checks for split totals in both directions and flags suspected duplicates for human review. It checks whole groups and searches for a unique combination of up to four parts among at most 16 candidates. Ambiguous sums and very broad candidate sets can leave rows unmatched. Include invoice IDs or references to narrow the search.

The difference is the bank amount minus the expected amount after fees. An unmatched bank outflow gets a missing-receipt flag. Other unmatched records stay visible. Severity and the 0–100 risk score help prioritize review. Inspect the source records before accepting any suggestion, particularly when multiple items share a date, amount or vendor.

## Deploy on Switchyard

1. Select **New service → Reconciliation Bot** in your target environment. Switchyard deploys the [Compose blueprint](switchyard.blueprint.yaml) with a generated `BOT_PASSWORD`, one private service and a persistent `ledger` volume. There is no published host port.
2. In **Variables**, set `PUBLIC_ORIGIN` to your exact HTTPS origin, for example `https://books.example.com`. Keep `LOCAL_AI_ONLY=true`. Deploy the changes.
3. Under **Networking**, route that HTTPS domain to `reconciliation-bot` on port `8080`. Preserve the public `Host` and `Origin` headers through the proxy. Sign in as `operator` using `BOT_PASSWORD` from the stack's variables.

For manual installation use **New service → Compose stack**, put a fresh password of at least 16 characters and your `PUBLIC_ORIGIN` in **Variables**, paste the blueprint into **Compose** and click **Save & deploy**. Set up networking as above.

Released dashboards build the kit from the matching Switchyard release tag. The standalone blueprint and development dashboards use the public repository's default branch. The chosen ref must already contain this directory. Use [docker-compose.yml](docker-compose.yml) to build an unpublished checkout locally.

For a fork or a pinned revision, set `RECONCILIATION_CONTEXT` to a trusted, publicly cloneable Git build context and rebuild. In a raw environment file, quote the value to preserve the `#` fragment.

```dotenv
RECONCILIATION_CONTEXT='https://github.com/OWNER/Switchyard.git#REF:kits/reconciliation-bot'
```

### Operation and storage

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `8080` | The image listens on `0.0.0.0:8080` inside the container. Local Compose publishes to host loopback only. |
| `DATA_DIR` | `./data` | Directory for `state.json`. Compose mounts `/app/data` from a named volume. |
| `BOT_PASSWORD` | Unset on native loopback | Enables HTTP Basic authentication as `operator`. Required for non-loopback listeners, Docker and custom origins. |
| `PUBLIC_ORIGIN` | Local loopback | Exact external origin, including a nonstandard port. Use HTTPS for custom hosts. |
| `LOCAL_AI_ONLY` | `true` | Limits inference to loopback and private IP addresses. |
| `SWITCHYARD_AI_BASE_URL` | Empty | Optional OpenAI-compatible local inference node. Empty keeps the bot offline. |
| `SWITCHYARD_AI_MODEL` | `llama3.2` | Model installed on the inference node. |

Run a single replica per data directory. All operators on one instance share a ledger and one account. Use separate deployments for different businesses. On a shared machine set a password even for local use. Keep the instance on a trusted network and terminate TLS before sending credentials over a network.

The service saves source records and decisions locally in plaintext. Restrict access to the host, use an encrypted disk and protect backups and downloaded reports. Stop the service before copying or restoring its data directory. `docker compose down` retains the named volume. Adding `-v` deletes it.

If a write would push `state.json` above 64 MiB, it fails with HTTP 507. Existing records and downloads remain available. Export the audit, stop the service and archive the entire data directory before starting a new ledger in an empty directory.

### Optional local AI

Point the bot at an inference node you control with a model already installed. For native execution on the same host, start the bot with the following variables.

```sh
LOCAL_AI_ONLY=true SWITCHYARD_AI_BASE_URL=http://127.0.0.1:11434/v1 \
  SWITCHYARD_AI_MODEL=llama3.2 npm start
```

For Docker or Switchyard, set the URL to a reachable private node, for example `http://192.168.1.42:11434/v1`. Loopback inside a container refers to that container. Limit the node's network access to the bot and ensure the node itself runs inference locally.

With local-only mode enabled, the bot accepts HTTP or HTTPS on literal IPv4 loopback, `[::1]`, `localhost` pinned to IPv4 loopback, and the private ranges `10/8`, `172.16/12` and `192.168/16`. Use a bare origin or the path `/v1` and a local model name with an optional tag. Credentials, queries, redirects, hosted model names and other hostnames are rejected. Keep the inference server offline so it cannot forward requests to a hosted provider. Explicit `LOCAL_AI_ONLY=false` also permits public HTTPS model hosts. That choice can disclose categorical information about your transactions.

Only a summary of reconciliation evidence goes to `/v1/chat/completions`. Amounts, dates, vendor names, IDs, descriptions, account numbers and notes stay out of prompts. The model can help explain a finding. The matcher and suggested journal lines always run locally. A missing endpoint, rejected URL, timeout or unusable response falls back to a deterministic explanation.

## HTTP API

Use the same origin as the dashboard. Include Basic credentials when configured. For each POST, send `Content-Type: application/json`, a matching `Origin` header and the latest numeric `revision` from `GET /api/state`. On a `409` conflict, fetch the latest state and review changes before retrying. Errors return `{"error":"..."}`.

| Method and path | Body beyond `revision` | Result |
| --- | --- | --- |
| `GET /health` | — | Public liveness check |
| `GET /api/state` | — | Current revision, batch, source counts, options, items and history |
| `POST /api/sample` | None | Replace all sources with the sample and return state |
| `POST /api/import` | Optional `bank`, `invoices`, `payouts` as CSV or JSON text. Optional `options` with `dateWindowDays` (0–90) or `toleranceCents` (0–10,000) | Replace supplied sources, preserve omitted ones and return new state. Send `"[]"` to clear one source. |
| `POST /api/items/:id/explain` | None | `source`, `explanation` and suggested `journal` lines with `side`, `account` and `amountCents` |
| `POST /api/items/:id/action` | `action` of `approve`, `resolve`, `ignore` or `reopen`, optional `note` up to 1,000 characters | Updated state with timestamped history |
| `GET /api/audit.csv`, `GET /api/audit.json` | — | Download a report with decisions and current findings |

Use the reconciliation item's `id` for actions, distinct from the IDs of its source records. For example, to load the sample into a **new, empty, unauthenticated local instance** at revision zero, run the commands below.

```sh
curl http://127.0.0.1:8080/api/state
curl http://127.0.0.1:8080/api/sample \
  -H 'Origin: http://127.0.0.1:8080' \
  -H 'Content-Type: application/json' \
  -d '{"revision":0}'
```

## Development

`src/server.ts` serves the API and the static files in `public/`. Ingestion, matching, suggestions, persistence and report formatting live in separate modules under `src/`. The runtime uses Node built-ins. The image copies compiled JavaScript, static assets and fixtures into a non-root Alpine runtime. Both Compose files use a read-only root filesystem and drop Linux capabilities.

```sh
npm run lint
npm run typecheck
npm test
```

The test command builds the project before running Node's test runner. Released under the [MIT license](../../LICENSE).
