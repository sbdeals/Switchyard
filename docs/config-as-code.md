# Config as code

Open an application’s **Build → Config as code** panel. The panel reads saved
settings when you expand it. Finish saving edits in other forms before comparing.

- **Export** lets you copy or download TOML or JSON. The file includes supported
  build and deployment fields. Environment blocks, registry credentials, URLs
  with webhook tokens and custom health shell commands stay out of the file.
  Check the start command for inline secrets before sharing an export.
- **Import** accepts a pasted config or an uploaded file. Review the changes
  field by field. The panel marks fields without a supported mapping as
  **Preview only**.
- **GitHub** reads the root of a public `https://github.com/owner/repo` using
  unauthenticated requests to `raw.githubusercontent.com`. Enter a branch or
  commit and choose **Preview config**. Expand the merged preview to see where
  each value came from. Use a commit SHA for repeatable results. For private
  repositories and other Git hosts, import a local file.

Compose and database services offer a read-only export under **Settings**
when portable fields are available. These can include Git watch patterns
for Compose and the saved replica count for a database. Application config
imports never change database scale or replace Compose YAML.

**Apply** saves the supported changes to the selected application. Review every
command first, especially when importing a public repository. Changes to the
schedule and watch paths take effect immediately. Deploy when ready to pick up
build and container changes. Switchyard does not fetch or apply the file on
each deployment.

The dashboard requires an editor session and checks application ownership.
A stale preview requires a refresh before applying. Builder, runtime and
schedule changes use separate Dokploy calls. If a call fails, refresh the live
settings and review the remaining changes before retrying.

The [CLI](cli.md#export-and-compare-service-configuration) also supports
read-only export and diff.

```bash
switchyard config export --service api > switchyard.toml
switchyard config diff railway.toml --service api
```

## Files and precedence

The GitHub preview and automatic CLI discovery select the first existing file.

1. `switchyard.json`
2. `switchyard.toml`
3. `railway.json`
4. `railway.toml`

Only a missing file advances to the next name. An invalid preferred file
reports an error. Each input is limited to 64 KiB. The GitHub reader rejects
redirects and allows 10 seconds per request.

Only keys present in the selected file override live settings. Empty
commands, empty lists and zero retries are explicit values. An invalid value
blocks the entire import. Unknown keys including `$schema` produce warnings
and are ignored. The parser never fetches URLs specified in a file.

## Schema and mapping

JSON uses optional `build` and `deploy` objects. TOML uses corresponding
tables or dotted keys. Values are case-sensitive.

| Key | Accepted value | Effect in Switchyard |
| --- | --- | --- |
| `build.builder` | `NIXPACKS`, `DOCKERFILE`, `RAILPACK` | Records an explicit builder choice for source builds. |
| `build.buildCommand` | String | Preview only. Put build commands in the build scripts or Dockerfile. |
| `build.dockerfilePath` | Relative path without `..` segments | Applies with the Dockerfile builder. Relative to the build path. |
| `build.watchPatterns` | Array of Git globs | Sets watch paths for a Git source, preserving the auto-deploy toggle. An empty array clears the filter. |
| `deploy.startCommand` | String | Sets the command appended to the container entrypoint. An empty string clears the override. |
| `deploy.preDeployCommand` | Nonempty string or array of nonempty strings | Preview only. Dokploy has no equivalent release hook in this integration. |
| `deploy.healthcheckPath` | Local path starting with `/` | Sets a Swarm HTTP check using curl in the container on its detected port. Requires curl. Clear a custom health command in Deploy before replacing it. |
| `deploy.healthcheckTimeout` | Positive integer seconds | Maps to Swarm’s per-probe timeout. Railway’s overall deployment deadline has different semantics. |
| `deploy.restartPolicyType` | `ALWAYS`, `ON_FAILURE`, `NEVER` | Maps to Swarm’s `any`, `on-failure`, `none` conditions. |
| `deploy.restartPolicyMaxRetries` | Nonnegative integer | Maps to Swarm’s `MaxAttempts`. |
| `deploy.cronSchedule` | Five valid UTC cron fields | Schedules a copy of the start command using `sh` inside a running container. Set the command first or in the same file. Change or remove the schedule in service settings. |
| `deploy.numReplicas` | Positive integer | Sets the desired replica count for the next deploy. |

The Swarm checks here are separate from continuous liveness probes configured
in service settings. The scheduled job uses an existing container. It does
not create a fresh deployment on each run.

### JSON example

```json
{
  "build": {
    "builder": "DOCKERFILE",
    "dockerfilePath": "Dockerfile",
    "watchPatterns": ["api/**", "!api/docs/**"]
  },
  "deploy": {
    "startCommand": "node server.js",
    "healthcheckPath": "/health",
    "healthcheckTimeout": 5,
    "restartPolicyType": "ON_FAILURE",
    "restartPolicyMaxRetries": 3,
    "numReplicas": 2
  }
}
```

### Equivalent TOML

```toml
[build]
builder = "DOCKERFILE"
dockerfilePath = "Dockerfile"
watchPatterns = ["api/**", "!api/docs/**"]

[deploy]
startCommand = "node server.js"
healthcheckPath = "/health"
healthcheckTimeout = 5
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 3
numReplicas = 2
```

The dependency-free reader in `dashboard/src/lib/config-as-code.ts` supports
tables, dotted keys, quoted keys, basic and literal strings, multiline strings,
decimal numbers, booleans and arrays with comments and trailing commas. Inline
tables, array tables, dates, nondecimal numbers, `inf` and `nan` are
unsupported. Strings cannot contain NUL. Parsing never runs commands.
