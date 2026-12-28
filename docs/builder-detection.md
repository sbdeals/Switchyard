# Builder detection

New dashboard Git URL and GitHub-provider services check for `Dockerfile` at the
configured build root before queuing their first deployment. A match sets
Dokploy's `buildType` to `dockerfile`. The Dockerfile path is relative to the
build root, because Dokploy adds that folder itself; the context path is the
build root, seen from the repository. Otherwise Nixpacks remains the default.
Overview and Build show whether the builder is automatic or chosen. Build shows
a sanitized failure reason when inspection cannot complete.

For Git URL quick deploy, leaving the branch empty resolves the repository's
default branch before saving the Dokploy Git provider. GitHub's repository API
supplies `default_branch`; other hosts use the protocol v2 `HEAD` symref from
`ls-refs`. Both Dockerfile detection and Dokploy clone use that resolved branch.
An explicit branch is preserved. If resolution fails, the provider uses `main`
and Overview/Build show **Default branch resolution failed: …; using main.**
The note persists across redeploys until the repository or branch changes.
Branch lookup and Dockerfile detection share the eight-second probe budget.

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
objects per pack, and a 64 KiB Dockerfile. DNS destinations are public-only by default and
pinned to the socket; redirects are revalidated; no source credentials, cookies,
or installation tokens are sent. Unsupported protocols, private repositories,
unavailable provider metadata, limits, and transport errors preserve the current
builder and produce a visible failure note. Private repositories can still be
deployed by choosing Dockerfile in Build.

## Operator allowlist for LAN Git servers

An operator can permit specific LAN Gitea, Forgejo, or other Git servers by
setting this environment variable on the **dashboard container** and restarting
it:

```text
SWITCHYARD_GIT_DETECT_ALLOW_HOSTS=10.142.0.2,git.lan
```

The default is empty. Entries are comma-separated exact hostnames or IP
addresses, without a scheme, port, path, or credentials. For example, an entry
`10.142.0.2` permits detection at `http://10.142.0.2:8418/dockerfile-go.git`.
Hostnames are case-insensitive; trailing DNS dots and IPv6 notation are
normalized. Wildcards, CIDRs, URLs, and malformed entries are ignored; matching
does not include subdomains. This setting is read only on the server and cannot
be supplied through a repository URL, quick-deploy input, or Build settings.

Allowlisting a hostname trusts its DNS answers, including private addresses.
Allowlisting an IP permits that exact address, including when reached through an
otherwise permitted DNS name; `localhost`, `.localhost`, and `.local` names
still require their own hostname entry. Any other private address in a mixed
DNS response remains blocked.
Each redirect destination is checked independently and must itself be public
or allowlisted. DNS pinning, TLS verification, credential rejection, and probe
time/size limits still apply. The exception affects repository inspection only;
it does not change Dokploy's clone configuration or supply Git credentials.

The generated domain prefers an explicit port, an existing domain port, or env
`PORT` over the Dockerfile's first literal TCP `EXPOSE` in the final stage (80,
443 or from 1024 up, if it has one). Named stage inheritance is supported;
variables and ports inherited from external base images are not guessed.

Builder provenance is stored atomically under `SWITCHYARD_BUILDER_STATE_DIR`.
By default it's a `builders` directory next to the file that
`SWITCHYARD_AGENT_KEY_FILE` names (`/app/data/builders` in CLI-managed
installations). Without that setting, it uses `~/.switchyard/builders`. Keep
this directory writable and persistent. If state is lost, existing
builders remain protected as chosen. Failure to persist an explicit choice
fails the save instead of risking a subsequent automatic override.

CLI uploads inspect the packed root `Dockerfile`. New/unconfigured apps select
Dockerfile, Nixpacks or a plain static site automatically. Use `switchyard deploy --check` to inspect a folder locally. Existing builders and custom Dockerfile
settings are preserved; `switchyard deploy --builder dockerfile` explicitly
switches a builder. The CLI prints the selected builder and its origin. It also
says when the app doesn't use the `Dockerfile`, when that file names no port,
and when it names another port than the URL uses.

## Verification on a test Dokploy host

1. Deploy a public fixture repository through **Add app → From a public Git link**. In Pro, use the **git repo url** field in **New service**.
   Use a multi-stage Dockerfile whose final stage contains `EXPOSE 9090`, with
   no env `PORT` or existing domain. Verify Dokploy shows `buildType=dockerfile`,
   `dockerfile=Dockerfile`, and `dockerContextPath=.` before the build; logs
   should follow Dockerfile stages. The generated domain should target 9090.
2. Repeat through a GitHub provider with a public fixture. For a nested build
   root such as `services/api`, verify `dockerfile=Dockerfile` and
   `dockerContextPath=services/api`, and that the build finds the file. Repeat
   with a public non-GitHub/GitLab host supporting protocol v2 shallow filtered
   fetches.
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
7. On a test host, quick-deploy a public fixture whose default branch is `master`
   without entering a branch. Verify `customGitBranch=master` in Dokploy and
   that its Dockerfile is detected. Specify a different branch explicitly and
   confirm it is kept. A fixture with an unreadable/malformed HEAD should fall
   back to `main` with a visible default-branch failure reason.
8. Quick-deploy an operator-controlled LAN fixture with the allowlist empty:
   expect the public-address failure note. Add only that fixture's hostname or
   IP to the dashboard environment, restart, and deploy again: verify default
   branch resolution and Dockerfile detection work. Unlisted LAN destinations
   and redirects to them must still be rejected by detection.

These host checks are manual; unit tests mock all repository and Dokploy traffic.
