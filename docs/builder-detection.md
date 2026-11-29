# Builder detection

New dashboard Git URL and GitHub-provider services check for `Dockerfile` at the
configured build root before queuing their first deployment. A match sets
Dokploy's `buildType` to `dockerfile`, with repository-relative Dockerfile and
context paths. Otherwise Nixpacks remains the default. Overview and Build show
whether the builder is automatic or chosen. Build shows a sanitized failure
reason when inspection cannot complete.

Saving a Build-tab choice, including **Keep this builder**, disables automatic
selection for that service. Automatic services are checked again on dashboard
source/branch edits and manual deploys, including after a repository/build-path
edit in Dokploy. Existing services without provenance are preserved as chosen;
this protects choices made before this feature or by another client. Dokploy's
own push webhooks do not run dashboard detection.

Public github.com/gitlab.com repositories use file APIs. Other public HTTP(S)
hosts use Git protocol v2 `ls-refs`, a shallow `blob:none` fetch, and a fetch of
only the Dockerfile blob. The dashboard needs no Git binary or new dependency.
Detection is bounded to 8 seconds, 8 MiB transferred, 16 MiB of expanded Git
objects per pack, and a 64 KiB Dockerfile. DNS destinations are public-only and
pinned to the socket; redirects are revalidated; no source credentials, cookies,
or installation tokens are sent. Unsupported protocols, private repositories,
unavailable provider metadata, limits, and transport errors preserve the current
builder and produce a visible failure note. Private repositories can still be
deployed by choosing Dockerfile in Build.

The generated domain prefers an explicit port, an existing domain port, or env
`PORT` over the Dockerfile's first literal TCP `EXPOSE` in the final stage. Named
stage inheritance is supported; variables and ports inherited from external
base images are not guessed.

Builder provenance is stored atomically under `SWITCHYARD_BUILDER_STATE_DIR`.
By default it lives beside the configured agent settings file, in a `builders`
directory (CLI-managed installations already persist this under `/app/data`).
Without that setting, it uses `~/.switchyard/builders`. No credential file is
read. Keep this directory writable and persistent. If state is lost, existing
builders remain protected as chosen. Failure to persist an explicit choice
fails the save instead of risking a subsequent automatic override.

CLI uploads inspect the packed root `Dockerfile`. New/unconfigured apps select
Dockerfile or Nixpacks automatically. Existing builders and custom Dockerfile
settings are preserved; `switchyard deploy --builder dockerfile` explicitly
switches a builder. The CLI prints the selected builder and its origin.

## Verification on a test Dokploy host

1. Deploy a public fixture repository through **New service → Git repo URL**.
   Use a multi-stage Dockerfile whose final stage contains `EXPOSE 9090`, with
   no env `PORT` or existing domain. Verify Dokploy shows `buildType=dockerfile`,
   `dockerfile=Dockerfile`, and `dockerContextPath=.` before the build; logs
   should follow Dockerfile stages. The generated domain should target 9090.
2. Repeat through a GitHub provider with a public fixture. For a nested build
   root such as `services/api`, verify `services/api/Dockerfile` and
   `dockerContextPath=services/api`. Repeat with a public non-GitHub/GitLab host
   supporting protocol v2 shallow filtered fetches.
3. Deploy a fixture without Dockerfile: expect Nixpacks (auto). Change an
   automatic service's branch/build root and deploy from the dashboard; verify
   it selects the builder for the new root. Choose Nixpacks in Build, save, and
   repeat the source change: it must remain Nixpacks (chosen).
4. Set `PORT=8080` before generating a domain: verify 8080 wins over EXPOSE.
   Confirm an explicit domain port also remains unchanged.
5. Use an inaccessible/private fixture or a host without filtered fetch support:
   deployment should still queue with the current builder, and Build should
   explain detection failure. Do not use internal production endpoints as tests.
6. Deploy a local fixture using `switchyard deploy <directory> --detach` and
   verify Dockerfile selection. Choose a builder in Build and upload again:
   confirm the CLI reports it as preserved. Verify `--builder` deliberately
   changes it. Restart the dashboard and confirm chosen/automatic labels persist.

These host checks are manual; unit tests mock all repository and Dokploy traffic.
