# Fleet and migration planner security audit

Reviewed on 2026-12-25. This review covers the two dashboard pages, three
POST handlers, both CLI command families, their shared parsers and generators,
browser storage and downloaded artifacts. See the [operator guide](fleet-migrations.md)
for sample commands, supported formats and cutover assumptions.

## Trust boundaries

These are advisory dry runs. Data enters through a dashboard form, a local file
or a built-in sample. No proposed node, application, DNS server, cloud API or
database is contacted. The dashboard still checks the session against its
configured Dokploy instance. Neither studio executes imported instructions,
applies a policy, starts replication or switches traffic.

| Route | Accepted input | Authorization and effects |
| --- | --- | --- |
| `/fleet` and `/migrations` | Current dashboard session | Verify on the server before rendering even the examples. Redirect expired sessions to sign-in and fail closed on verification errors. |
| `POST /api/fleet/analyze` | `plan` | Return the validated inventory, findings and permitted configurations. |
| `POST /api/migrations/import` | `content` and optional `filename`, `provider` | Return a newly constructed service plan. Discard the source. |
| `POST /api/migrations/playbook` | `profile` | Return deterministic preflight checks, estimates and a runbook. |

All three handlers use [plannerPost](../dashboard/src/lib/planner-api.ts).
The existing [proxy](../dashboard/src/proxy.ts) remains in force. Direct handler
calls also require `isDashboardMutation` and `requireApiSession` before reading
the body. Tests cover missing or foreign origin evidence, denied, expired and
unavailable sessions, malformed requests and unsolicited account or resource IDs.
RBAC follows Switchyard's account-level API pattern. The only material analyzed
belongs to the requesting caller. There is no server-side lookup, saved project,
service mutation or Docker access to authorize. Any future managed-service
operation will need a separate ownership check.

## Findings and resolutions

### Untrusted input and secrets

| Finding | Resolution |
| --- | --- |
| A YAML scalar alias could copy an environment secret into a service or volume name. A graph walk alone misses scalar aliases. | Reject anchors while parsing, before aliases can be expanded into metadata. Reject merges, shared objects, unsafe keys and cycles. Use the JSON schema for YAML. |
| Secrets could be repeated in filenames, mounts, names, references, commands and probe URLs. Parser errors and command-line diagnostics could echo input. | Export variable names, flags and validated references only. Check retained metadata for token patterns and reuse of identified credentials, including URL credentials. Drop bind sources, defaults and arbitrary commands or probes. Use generic errors without source lines, argument values, filenames or stack traces. |
| Ambiguous or malformed ports, cron expressions and paths could enter a plan. | Require bounded whole numbers, numeric five-field schedules with valid ranges and steps, safe path segments and a basename for provider detection. Only common credential-free probes and recognized command recipes survive. Review omitted settings privately. |
| A malformed Procfile could trigger excessive backtracking. Repeated assignments under long TOML headers magnified parser work. | Parse bounded process names and commands in a single pass per line. Bound TOML key paths and reuse established sections. Test long malformed inputs, deep documents and duplicate definitions. |
| Declared lengths can be false or absent. A file can grow or be replaced after inspection. | Limit actual JSON bytes to 256 KiB, refuse compressed and non-JSON bodies and decode strict UTF-8. Bound provider sources to 64 KiB, 8,192 tree nodes and depth 24. Limit CLI profiles and playbooks to 64 KiB and fleet files to 128 KiB. Recheck descriptor identity and cap reads even after opening. |
| Local paths could select URLs, parent paths, links, devices or pipes. | Reject these before reading. Check parent directories and regular files, apply no-follow and nonblocking flags where supported and create new inventory files exclusively with mode 0600. Use a trusted private working directory to avoid concurrent directory replacement. |

The import form clears submitted source material and uses a same-origin POST
with redirects disabled. Planner responses specify no-store. No raw import is
saved in browser storage, CLI configuration or the dashboard store. Only an
explicit fleet save writes a validated snapshot under a namespace derived from
the normalized account email. Account changes reset planner state. Local storage
offers no confidentiality against other users of the browser profile. Keep
identifiers free of secrets, keep exports private and disable request-body
logging at any upstream proxy. A valid-looking identifier or Access application
audience cannot prove what the operator intended to paste.

### Network policy and command safety

- **SSRF and origin confusion.** Neither heartbeat display nor validation
  performs DNS resolution or probes. Origins use canonical, unique device IPv4
  addresses within the tailnet range. Exclude reserved addresses, alternate IP
  encodings, userinfo, arbitrary URLs, control characters and invalid labels.
  A public hostname is used for ingress matching and TLS verification. Confirm
  device ownership and certificate identity independently.
- **Excess access.** Check node roles, route kind, hostname and known listener
  ports separately. Deny public databases, inference endpoints and internal
  stack ports even when Access is enabled. Require Access and TLS for public
  administration. Reject wildcard grants and hosts, unintended connector
  access to private services, unrestricted SSH and missing terminal 404 rules.
  Critical findings suppress generation and return CLI exit code 2. Repairs
  recheck the current finding and narrow access or restore a safeguard.
- **Generated shell and policy.** Validate identifiers before interpolation.
  Use per-device tags and single-port grants, pinned origins and quoted YAML.
  A setup block matches the local tailnet address and requires a separate
  `SWITCHYARD_EXPOSE=yes` decision on the connector to publish. Review existing
  additive tailnet permissions, Access policies and host firewalls separately.
  A different service listening on an approved port cannot be detected statically.
- **SQL and artifact integrity.** Use fixed libpq service names with TLS
  verification. SQL uses quoted identifiers and literals for catalog-derived
  names. Never execute instructions from uploaded files. Regenerate saved
  playbooks from the validated profile and compare the complete export,
  rejecting shadowed keys, changed commands and extra data. This verifies
  consistency only. Establish provenance separately.
- **Rollback and retained WAL.** Before resuming source writes, stop logical
  apply workers and account for the replication slot. Monitor retained WAL and
  confirm retirement on both completion and rollback. Require counts, content
  hashes, sequence state, object checks and explicit write fencing. Once the
  target has accepted writes, preserve both sides and reconcile before reversal.
  Operator attestations and estimates need a real rehearsal.

### Accessibility and state safety

The review found focus loss after disabled or removed controls, truncation of
oversized pasted input, stale cutover confirmations across target changes and
an invalid selection when appending a route. The studios restore focus, announce
outcomes, reject oversized pastes before truncation, reset dependent evidence
and validate selections before editing. Topology peers are keyboard controls.
Code previews support keyboard scrolling and manual selection if copying fails.
Forms use accessible names, visible focus and text status alongside color.

## Post-fix verification

- **182 dashboard regression tests** cover fleet policy, parsing, playbooks,
  page access, API protection and UI behavior. **17 CLI tests** exercise the
  built executable with network and child execution guards.
- Independent final checks exercised 17 additional API requests using a mock
  session and 34 CLI output cases in text and JSON. Synthetic secrets remained
  absent from the results and error paths. The review also covered 176 malformed
  command inputs, parsed the ACL JSON and ingress YAML, syntax-checked 39 shell
  snippets with `sh -n`, inspected PostgreSQL 17.12 client flags and rechecked
  36 combinations of cutover settings after the replication cleanup fix.
- Rendered 52 UI states with 609 controls, 55 focusable code previews and 14
  ID references. Across 114 theme comparisons the minimum measured ratios
  were 4.82 to 1 for text, 3.02 to 1 for borders and focus, and 5.69 to 1
  for white button text. These were component and theme checks. A live
  screen-reader and browser walkthrough remains outside this review.
- No live deployments, tunnels, databases or managed services were used.
  Portable syntax checks cannot establish provider acceptance, effective
  network isolation or database compatibility in an operator's environment.

The full dashboard suite passed with one Docker Compose check skipped. The
review environment blocked socket operations and subprocess output. The same
21 CLI tests failed on the unmodified base `980b4b8` and the candidate in
the diagnostic run. The CLI planner tests also passed after a clean offline
install without dashboard dependencies. The webpack verification used local
Geist files and Next's in-process TypeScript checks. Standard production build
and full CLI verification still require an unrestricted runner.

Run the focused suites from the repository root with installed dependencies.

```sh
(cd dashboard && npx vitest run src/lib/fleet-mesh src/lib/migrations src/lib/planner-)
(cd cli && npm run build && node --test test/fleet.test.mjs test/migrate.test.mjs)
```
