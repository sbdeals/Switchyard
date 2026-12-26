# Switchyard blueprints

A blueprint describes a stack you can preview and create in an existing
Dokploy environment. Start with plain English or bring a version 1 JSON or
YAML file. The built-in composer works without an API key.

## Dashboard

1. In Workspace, open **More tools → Blueprint**. To carry over your deployment
   destination, choose **Add app → Describe an app** in Simple,
   **New service → Describe a stack (Blueprint)** in Pro, or **Build with
   Blueprint** in the **App catalog**. Choose a starter,
   describe your stack or select **Import JSON or YAML** and paste a file.
2. Select **Preview blueprint**. Inspect the graph and expand each resource.
   Review image sources, Compose commands, mounts, public domains and variables.
   Choose the project and environment, then fill in the required inputs.
   The preview updates as you edit.
3. Copy or download the template to reuse it. Exports retain placeholders.
   Keep credentials out of prompts and files. Use secret inputs for existing
   credentials and generated secrets for new ones.
4. Select **Deploy Blueprint**. To provision resources without starting them,
   clear **Deploy after creation** and select **Create resources**.
   Follow the progress and finish the checklist, including any account setup,
   device pairing or workflow configuration.

### Use a saved AI node

Owners, admins and editors can select a [local AI node](ai-nodes.md) before
previewing. The node fixes the destination to its project and environment.
The composer uses the Ollama root URL or the OpenAI-compatible base URL
including `/v1`, and fills in the default model. Review these values under
**Inputs**. Go back to select another node. The separate model endpoint under
the description controls which model generates the blueprint.

For an import, declare a URL input named `SWITCHYARD_AI_BASE_URL` or a
provider-specific input such as `OLLAMA_BASE_URL`, `OPENAI_API_BASE_URL`
or `ANTHROPIC_BASE_URL`. Reference it directly in a service variable, for
example `OLLAMA_BASE_URL: "${{input.OLLAMA_BASE_URL}}"`. Use a string input
named `AI_MODEL` for the model. Anthropic-compatible nodes require an import
with a compatible client. Exports keep these placeholders. Blueprint never
copies the saved key. Supply a separate secret input if the client requires
credentials. After creation, **Flow & Health** shows the connection to each
service that references the endpoint input directly.

## Example

Save this as `admin.yaml` to run a private Directus dashboard with Postgres.
The administrator email is supplied at deployment. Switchyard generates the
password and signing secret and wires the database connection.

```yaml
version: 1
name: Company dashboard
description: Manage internal records in Directus.
inputs:
  - key: ADMIN_EMAIL
    label: Administrator email
    type: email
    required: true
databases:
  - id: db
    name: Company data
    kind: postgres
    dockerImage: postgres:17
    databaseName: company
    databaseUser: app
services:
  - id: admin
    name: Admin
    role: dashboard
    source: { type: docker, image: "directus/directus:11" }
    port: 8055
    healthCheck: { path: /server/health }
    volumes:
      - { name: uploads, mountPath: /directus/uploads }
    env:
      DB_CLIENT: pg
      DB_CONNECTION_STRING: "${{db.DATABASE_URL}}"
      ADMIN_EMAIL: "${{input.ADMIN_EMAIL}}"
      ADMIN_PASSWORD: "${{secret:32}}"
      SECRET: "${{secret:32}}"
connections:
  - { from: db, to: admin, label: Company records, envVar: DB_CONNECTION_STRING }
postDeployNotes:
  - Arrange private access to port 8055 and check /server/health.
  - Retrieve ADMIN_PASSWORD from Variables and sign in with the supplied email.
```

## CLI

Use `switchyard` after a global install or substitute `npx switchyard-cli`.
Replace the sample project, environment and email with your own.

```sh
switchyard blueprint validate admin.yaml --json
switchyard blueprint plan admin.yaml --input ADMIN_EMAIL=ops@example.com
switchyard blueprint apply admin.yaml --project Company --env staging --input ADMIN_EMAIL=ops@example.com --deploy
```

To generate a file from a prompt, run
`switchyard blueprint plan --describe "An API with Postgres, Redis and a background worker" --out api.yaml`.

- `validate` checks the template. `plan` reports missing inputs and previews
  the creation order. Both work without signing in to Dokploy.
- `--out` writes a reusable template to a new file. A `.json` extension selects
  JSON. Other extensions use YAML. Repeat `--input KEY=value` for each input
  on plan and apply. Command arguments can appear in shell history and process
  listings, so prefer the dashboard for sensitive inputs.
- `apply` accepts project and environment IDs or names. Without `--project`,
  it uses the current directory's link or the only project. Without `--env`,
  it uses the linked environment when using that link, otherwise the project's
  default, sole environment or unique `production` environment.
- `apply` creates resources by default. Add `--deploy` to queue deployments.
  All commands accept `--json`. Applying with JSON output or without a terminal
  requires `--yes` to confirm.

## MCP

Call `plan_blueprint` with exactly one of `prompt` or `blueprint` and optional
`inputs`. For Codex, send `blueprint` as JSON or YAML text and `inputs` as a
JSON object encoded as text. Clients can also pass parsed objects. Review
the returned `blueprint`, `yaml` and `plan` with the user. Use `list_projects`
to confirm the destination IDs. Pass the reviewed `blueprint`, the same
`inputs`, `projectId` and optional `environmentId` to `apply_blueprint`.
Set `autoDeploy` to `true` to queue deployments. It defaults to `false`.

## Version 1 reference

Set `version: 1`, `name` and `description`. Include at least one database or
service. Optional metadata includes `archetype` and a list of `tags`.

| Field | Contents |
|---|---|
| `inputs` | Each entry has `key`, `label` and `type` (`string`, `url`, `domain`, `email`, `secret`, `number` or `boolean`). Optional fields include `required`, `default`, `description` and `placeholder`. Secrets cannot have defaults. |
| `databases` | Use a unique `id`, a `name` and a `kind` of `postgres`, `mysql`, `mariadb`, `mongo` or `redis`. Set `dockerImage`, `databaseName` and `databaseUser` as needed for the engine. |
| `services` | Use a unique `id`, a `name` and a `source` object. Set its `type` to `docker` with `image`, `github` with public `repo` and optional `branch`, or `compose` with `yaml`. Optional fields include `role`, `port`, `healthCheck`, `domains` and `volumes`. |
| `connections` | Each wire goes `from` a provider ID `to` a consumer ID. Optional fields include `label`, `protocol` and `envVar`. References also create dependencies. Unknown targets and cycles fail validation. |
| `postDeployNotes` | A list of follow-up instructions. |

Both resource types accept `env`, `notes` and an optional canvas `position`
with `x` and `y`. Each volume needs a `name` and `mountPath`. A domain needs
a `host` and accepts `port`, `https` (default true) and `path` (default `/`).
Health checks accept `path`, `port` and `intervalSeconds` (default 30).
Set `role` to `input`, `ai`, `worker`, `api`, `dashboard`, `automation`, `media`
or `web`. The canvas shows `automation` as Worker and `api`, `media` and
`web` as Dashboard. Omit the role for automatic detection.
For Compose stacks with several containers, define routing, health
checks and volumes in the Compose file. The preview shows the final file for
single-container stacks with blueprint-level settings.

Use `${{input.KEY}}` to insert an input and `${{id.VAR}}` to
reference a resource variable. Examples include `${{cache.REDIS_URL}}` and
`${{api.BASE_URL}}` for a service with a declared port. Each `${{secret:N}}`
generates N random bytes encoded as hex during apply, with N from 16 to 128.
To share one generated value, reference the variable containing it.
Use a `secret` input without a default for an existing credential. Validation
rejects hardcoded passwords and API keys in recognized environment fields.
Keep secrets out of free text and raw Compose files, which appear in exports.

## Optional model

Set `SWITCHYARD_BLUEPRINT_LLM_URL` in the process generating the blueprint
(dashboard container, MCP server or CLI). Set `SWITCHYARD_BLUEPRINT_LLM_MODEL`
to the model name and `SWITCHYARD_BLUEPRINT_LLM_API_KEY` if authentication
is required. Use a trusted HTTP(S) endpoint reachable from that process.
Prefer HTTPS for remote endpoints. Keep credentials, query parameters and
fragments out of the URL.

Generation sends the prompt to `/v1/chat/completions` with a 15-second timeout
and redirects disabled. The client checks IP addresses at connection time,
blocks link-local and cloud metadata addresses, and accepts up to 1,000,000
bytes of uncompressed JSON. An explicit `llm` object with `url`, optional `model`
and optional `apiKey` on `POST /api/blueprints/generate` replaces the server
configuration entirely. If the model is unavailable or returns an invalid
blueprint, the plan includes a warning and uses the built-in composer.
Imported templates and deployment inputs stay out of model requests.

## Dashboard API

Use the signed-in dashboard session and same-origin POST requests up to
1,000,000 bytes. Owners, admins and editors can apply blueprints, use saved
AI nodes and contact a model. Members and viewers can preview imports and
use the built-in composer when no model endpoint is configured. Dokploy
checks each write with the signed-in user's session.

| Endpoint | Request | Response |
|---|---|---|
| `/api/blueprints/generate` | `prompt` and optional `llm` and `inputs` | `blueprint`, `yaml`, `plan` and `canApply` |
| `/api/blueprints/plan` | `blueprint` and optional `inputs` | `blueprint`, `yaml`, `plan` and `canApply` |
| `/api/blueprints/apply` | `projectId`, `blueprint` and optional `environmentId`, `inputs` and `autoDeploy` | `ok`, `steps`, `created`, `positions`, `postDeployNotes` and failure details |

To bind a saved node, include `aiNodeId`, `projectId` and `environmentId`
in all three requests. Merge the preview's `aiInputs` into `inputs` for
subsequent plans and apply. If the endpoint or model changes, preview again.

Set `Accept: application/x-ndjson` on apply for streaming `step` and `done`
events. Check the final result for success. The workspace saves positions
locally in the browser. CLI and MCP return the same mapping by created ID.

## Recovery

Apply creates new resources each time. A successful deployment request means
Dokploy queued the work. Check service status and logs before routing traffic.
On failure, Switchyard stops at the failed step and reports created IDs and
manual rollback guidance. A timed-out operation may still complete. Check
Dokploy before retrying and remove only unused resources after reviewing
their data and volumes.
