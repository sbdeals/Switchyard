# Fleet mesh and guided migrations

Both tools are dry runs. They share the same TypeScript engines in the dashboard
and the `switchyard-cli` package. The CLI works without Docker, a login or a
network connection. The dashboard requires a current Dokploy login, even for
samples. Neither planner applies a configuration, runs a command or opens a
connection to a proposed node, provider or database.

## Plan a fleet

Open **Fleet** at `/fleet`. Start with **Hybrid cloud** to see the public
web app, its tunnel connector and the private Postgres and Apple Silicon
inference nodes. Follow an incoming or outgoing link to focus a peer. Use
**Private homelab** to see a fleet with no public routes. **Unsafe example**
starts on the policy report. Apply individual fixes, then review the regenerated
configuration.

```sh
switchyard fleet inventory --sample hybrid
switchyard fleet init fleet.json --sample hybrid
switchyard fleet validate fleet.json --dry-run --json
switchyard fleet generate acl fleet.json
switchyard fleet generate ingress fleet.json
switchyard fleet generate commands fleet.json
```

`init` creates a new file exclusively. `sample homelab` prints an editable plan
without creating a file. `generate all` returns a JSON bundle of the policy,
ingress, setup commands and operator notes. For a negative test, run
`switchyard fleet validate --sample unsafe --json` and expect exit code 2.

Download or import fleet JSON to move between the CLI and the dashboard.
**Save in browser** overwrites one account-scoped copy on this device.
**Clear saved copy** leaves the open draft in memory. Anyone with access to
the browser profile can inspect local storage. Use a private browser profile and
keep exports private. Keep keys, credentials and tunnel tokens out of inventory.

### What the plan controls

- Give each node a unique lowercase ID, hostname and assigned tailnet IPv4.
  Choose one or more roles from `app`, `db`, `local-ai` and `edge`. Designate
  an edge node as the connector. Capacity is in CPU cores, GB of RAM and GPU
  cores. Heartbeats are operator-supplied UTC timestamps. A sample simulates
  them. The UI refreshes the display every 30 seconds. Heartbeats age from
  online to stale at two minutes and offline at ten minutes.
- Define one service per destination and TCP port. Keep AI and databases private.
  Use grants to give the application node access to individual private ports.
  The engine derives connector grants for the public routes. Keep a public
  connector separate from clients that need private data access.
- Replace example domains, IPs and hardware data. An admin route requires
  verified HTTPS to the origin and an Access team name and 64-digit hexadecimal
  application audience. The audience identifies an application. Never paste
  a service token. Configure the matching Cloudflare Access policy separately.
- Review the generated [Tailscale policy](https://tailscale.com/docs/reference/syntax/policy-file)
  against your existing policy. Preserve other required rules, remove overlapping
  wildcard allows and keep a recovery session. Assign each generated tag to one
  device. Check MagicDNS, OS support for Tailscale SSH and the intended non-root
  login accounts. Restrict listening addresses and enforce host firewalls.
- Review the [Cloudflare ingress rules](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)
  and [origin settings](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/).
  The certificate on a TLS origin must cover its public hostname. Verify the
  destination and Access policy before creating DNS records. The generated
  first-time setup assumes a signed-in Tailscale device and a new tunnel name.
  On the connector, save the YAML as `ingress.yml` in a trusted directory.
  Only set `SWITCHYARD_EXPOSE=yes` in the operator shell after approving publication.
  Keep the resulting tunnel credential file on the connector.

## Map an existing application

Open **Migrations → Import services** at `/migrations`. Choose a sample, upload
one UTF-8 file or paste a configuration. Remove credentials first. For a
project with Vercel and Compose, import each file separately. Compare service
mappings, ports, volume destinations and references before recreating settings.
Supply actual variable values separately through your normal secrets workflow.

```sh
switchyard migrate import --sample render --json
switchyard migrate plan railway.toml --dry-run
switchyard migrate import docker-compose.yml --provider compose --json
```

| Sample or provider | Accepted source | Review before deployment |
| --- | --- | --- |
| `railway` | `railway.json`, `railway.toml` | Private DNS, variables, region and environment overrides. The sample groups per-service settings for a single inventory. |
| `render` | `render.yaml` or `.yml` | Service bindings, groups, scaling, disks, managed Postgres and cron jobs |
| `vercel` | `vercel.json` | Edge behavior, scheduled endpoints, KV and Blob |
| `heroku` | `Procfile` | Buildpacks, add-ons, config vars and release commands |
| `compose` | `docker-compose.yml`, `compose.yaml` and alternate YAML extensions | Host mounts, image selection, dependencies, published ports and external files |

File names and content guide detection. Choose the provider for ambiguous
content. Flatten YAML anchors and merges before importing. Railway TOML
supports tables, dotted keys, strings, booleans, decimal numbers and arrays.
The importer accepts five numeric cron fields. It retains only recognized
credential-free command forms and common readiness paths. Review withheld
commands and custom probes privately. The checklist retains variable names,
required and secret flags, and recognized references such as Railway
`${{db.DATABASE_URL}}`, Compose `${LOG_LEVEL:-info}` (without the default),
Vercel `@name` and Render service or database bindings.

## Rehearse the cutover

Select **Cutover playbook → Try Supabase sample** for a 64 GiB production
example. **Start fresh** clears the example evidence. Enter rehearsed values
and deliberately confirm each check. Download either the profile or the full
playbook. To repeat the rehearsal in a private working directory, use fresh
filenames for the redirections below.

```sh
switchyard migrate profile postgres-to-supabase --json > profile.json
switchyard migrate playbook --profile profile.json --dry-run --json > playbook.json
switchyard migrate validate --playbook playbook.json --json
switchyard migrate playbook postgres-to-postgres --method logical
switchyard migrate playbook app --dry-run
```

Edit the profile to model an actual system, then regenerate the playbook.
Validation compares the saved export to a fresh run, including order and
commands. Only formatting whitespace can differ. This checks consistency.
It does not authenticate its author or validate a real database.

Automatic mode selects logical replication when the profile confirms
replication and replica identities. Otherwise the entire dump, restore and
verification take place under a write freeze. Compare the estimated freeze
with the approved window. For the default sample the logical path budgets 13
minutes. `--method dump` budgets 25 minutes and exceeds the sample's 20-minute
limit. Both targets need a rehearsal, a tested backup and a rollback deadline.

The database runbook covers reviewed application tables in the public schema.
Plan other schemas, large objects, materialized views, buckets and external
dependencies separately. Confirm privileges, RLS, extensions and pool behavior
before admitting clients. Check row counts and hashes on both frozen sides.
**The last instant switch back is before the first application write on the
target.** After that, fence both sides and reconcile target changes before
restoring source traffic. A dry run cannot guarantee uninterrupted writes.

## CLI limits and exit codes

Use local regular UTF-8 files, without symlink components or parent traversal.
Fleet input is limited to 128 KiB. Provider files, profiles and playbooks are
limited to 64 KiB. Exit code 0 indicates success, 1 indicates invalid input or
an I/O error, and 2 indicates critical fleet violations or a blocked cutover.
Use `--json` for machine-readable results. See the
[security audit](SECURITY_AUDIT_FLEET_MIGRATIONS.md) for trust boundaries.
