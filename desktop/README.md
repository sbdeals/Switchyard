# Switchyard Desktop

The one-click app: double-click, and the window becomes your Switchyard
dashboard with the whole Dokploy stack running underneath. This package is a
GUI shell around the CLI's converge logic — it imports `cli/src/core/*` and
`cli/src/platform/docker-desktop.ts` directly, so the CLI stays the single
source of truth for HOW the stack is provisioned.

## Windows pairing

Computer use is optional. Connecting an existing [NVIDIA NOCA controller](https://docs.nvidia.com/noca/docs/how-it-works/controllers)
in **Settings → Computer use** does not install any software or start a service.
The packaged Windows app can also manage a local Desktop controller that you
have explicitly paired. This requires a separate local setup.

* Use the [NVIDIA v0.0.2 Windows x64 package](https://github.com/NVIDIA/NOCA/releases/tag/v0.0.2).
  Verify the signed release and place the original `computer_controller.exe`
  in `%LOCALAPPDATA%\Switchyard\NOCA`. Restrict this folder to your account and SYSTEM.
* Use `ca.pem`, `leaf.pem` and `leaf-key.pem` for the private TLS connection.
  The server certificate must cover `host.docker.internal`. Use NVIDIA's
  `sha256-v1` credential file format in `controller.auth`. Keep the bearer
  token and private key out of chat and source control.
* In Settings, connect Desktop at `https://host.docker.internal:18963` using
  the CA and token. To enable automatic startup, put the matching computer
  revision from the authenticated `/api/agent/computer-use` response into
  `pairing.json` as `{"revision":"<revision UUID>"}` in the same folder.
  A new connection needs a new pairing. The revision is an identifier,
  separate from the token.
* Switchyard checks the local pairing and executable digest before launching
  as your signed-in user. The controller listens on `127.0.0.1:18963`.
  The desktop must be unlocked. By default you approve each task once. A
  floating banner appears before the first desktop action. Press **Esc** or
  click **Stop** to cancel. If the banner or hotkey is unavailable, the task
  cannot start. You can choose per-action approval in **Settings → Computer use**.
  Disconnect in Settings to revoke the grant. Quit from the tray to stop
  the controller that Switchyard started.
* On Windows the supervisor joins a private job before starting NOCA.
  Windows closes its controller, listener and worker when the supervisor
  exits, including when an installer abruptly closes Switchyard. If job
  setup fails, the supervisor leaves computer use off. Switchyard never
  takes over a listener that is already running. For the first upgrade
  from a preview that predates job supervision, quit that preview from
  the tray before installing.

## What it does on launch

1. **Prereq wizard** (first run only): if Docker Desktop is missing, it
   downloads the official installer and runs it — elevated on Windows
   (`install --accept-license` after the user accepts in our UI), silent
   attach+copy on macOS with a Finder fallback. Handles the reboot-required
   (3010) case.
2. **Engine**: starts Docker Desktop if needed and checks for a responsive
   engine. On Windows, a normal launch opens a healthy, matching local
   dashboard directly. It verifies the version, configuration, networks,
   ports, Dokploy health and any enabled local router. Use **Restart /
   converge** from the tray to run the full startup checks on demand.
3. **Converge** runs when setup or repair is needed. As with `switchyard up`,
   Desktop checks [Swarm readiness](#docker-swarm-startup), resolves port
   conflicts, sets up the admin account, starts Dokploy and Switchyard, and
   verifies their health. The status view shows progress and recovery options.
4. **Auto-login**: mints the dashboard's `switchyard_session` cookie itself
   (it knows the admin credentials and the session secret from config.json)
   and injects it into Electron's cookie jar — the window opens straight into
   the workspace. Mirror of `dashboard/src/lib/session.ts`; keep in sync. When
   that session ends, after a week or after three days without use, the app
   signs in again the same way. If Dokploy requires two-step verification,
   complete sign-in in the dashboard. **Show sign-in details…** in the tray
   shows the installed account and lets you copy its password.
5. **Tray**: open dashboard/Dokploy, start/stop/restart the control plane, reset
   control-plane data (purge + reinstall), start-at-login toggle, update check, quit
   (the stack keeps running — containers are `restart unless-stopped`).

## Agent

Open **Agent** in the dashboard to use the assistant. Voice can request the
microphone only in the Agent window. Camera access stays disabled.

While you work elsewhere, the app can show system notifications for pending
approvals, including when the window is hidden in the tray. Click a notification
to review the request under **Agent → Activity**. Only the dashboard can approve
or decline the request. Signing out withdraws pending notifications.

For access to one project or environment, open **Connect AI agent → Scoped access**
in the dashboard and follow the [grant setup](../mcp/README.md#share-one-project).

The tray's **Connect AI agent (MCP, full owner access)** command lets a trusted
client read secrets, deploy apps and remove services across your projects.
To grant this access, select your client and click **Copy command**. Run it
in a terminal with the [Switchyard CLI](../docs/cli.md) installed, then
restart the client. Desktop and the CLI share the same local configuration.
The copied command contains no credentials. See the [MCP guide](../mcp/README.md)
for the tools this makes available.

## Connect to a second local installation

Use `--connect-local` when Switchyard and Dokploy are already running on
separate, trusted loopback ports. Add `--agent` to open Agent directly. The
window title shows the dashboard port. The tray offers **Show** and **Quit**.

Set `SWITCHYARD_CONFIG` for this launch to the absolute path of the second
installation's private JSON profile. It must contain `dashboardPort`,
`dokployPort`, `adminEmail`, `adminPassword` and `sessionSecret` from that
installation. Specify both ports as numbers. Leave `dokployUrl` empty or
use the matching local HTTP address. Keep the file private and never copy
credentials between installations.

From a PowerShell window in the directory containing the executable, run

```powershell
$previous = $env:SWITCHYARD_CONFIG
try {
  $env:SWITCHYARD_CONFIG = (Resolve-Path -LiteralPath '.\second\config.json').Path
  Start-Process -FilePath '.\Switchyard.exe' -ArgumentList '--connect-local', '--agent'
} finally {
  $env:SWITCHYARD_CONFIG = $previous
}
```

The app keeps Electron data beside the profile in `config.json.desktop` and
uses a fresh in-memory session. It checks dashboard and Dokploy readiness,
signs in using the profile, and verifies the session against the dashboard.
If those checks fail or sign-in requires a verification code, the client
stops. For interactive sign-in, open the local dashboard in a browser.

This mode skips Docker setup, repairs, desktop updates and the Windows
login setting. Dashboard actions still affect the connected installation
with the signed-in account's permissions. Signing out closes the client.

Stop keeps deployed workloads running and preserves all volumes; ingress
stops, so app URLs may be unavailable. Reset deletes Dokploy metadata and
control-plane data, leaving workloads and their volumes orphaned. Remove
workloads through Dokploy before resetting for a clean install. Automatic
ownership-aware workload/orphan cleanup remains a follow-up.

## Docker Swarm startup

Desktop and `switchyard up` on Windows and macOS keep each startup attempt
on one Docker context. A new attempt picks up a changed selection. Explicit
`DOCKER_HOST` and `DOCKER_CONTEXT` settings still take precedence. Confirm
that they point at the local engine holding your data.

During a Docker restart or leader election, Switchyard waits up to a minute
per readiness check. It initializes only an inactive Swarm. Before creating
the attachable overlay it verifies the same engine, active membership,
manager control, no Swarm error and a successful node listing.

If startup stops, these checks are read-only:

```sh
docker context show
docker info --format 'state={{.Swarm.LocalNodeState}} manager={{.Swarm.ControlAvailable}}'
docker node ls
```

For a worker or an unexpected engine, select the intended local manager.
Wait for `active`, `manager=true` and a working node list, then choose **Try again**.
If Docker reports an expired node certificate, first verify the system clock
and context. Updating Switchyard cannot renew that certificate. **Do not reset
Docker, leave the Swarm or reset the control plane.** Check for another healthy
manager. If recovery is necessary, plan downtime and take a private
[Docker Desktop backup](https://docs.docker.com/desktop/settings-and-maintenance/backup-and-restore/)
with Docker fully stopped. Preserve bind mounts, Switchyard configuration,
[Swarm state and keys](https://docs.docker.com/engine/swarm/admin_guide/#back-up-the-swarm).
Test recovery on an isolated copy first.

### Start without automatic app repairs

After restoring the Swarm, quit Switchyard from the tray. For one launch,
set `SWITCHYARD_RECOVERY=1` in the environment of the Desktop process only.
The assistant stays asleep in recovery mode. A value saved in Windows
user environment variables also affects future Start menu launches.
Switchyard skips automatic Compose repairs, HTTP log setup and local ingress
setup. It still checks the manager, saves configuration and can create or
update Dokploy services and the dashboard. Review your apps before you
quit and launch normally to resume automatic repairs.

## Desktop updates

On Windows, **Settings → About** shows the running desktop version. If the
dashboard or bundled CLI differs, About lists each version separately.
**Copy the details** includes all three. Browsers and older clients can
report only the dashboard version.

The desktop build requires matching desktop and CLI package versions. The
bundled CLI selects the matching dashboard image on startup, unless you
explicitly configured a different image tag.

**Stable** is the default on Windows. In the installed app, open **Settings → About**,
select **Beta** under **Update channel** and confirm **Use Beta**. The Switchyard
tray menu has the same setting. **Check for updates** in About checks the
chosen channel through the Windows updater.
Switchyard saves your choice and checks for an update. Beta builds may be
less reliable. This channel also accepts newer stable releases.

The Windows updater looks at the first compatible release in the GitHub feed.
If a stable patch ships after a higher-numbered beta, that patch can take
precedence in the feed until the next beta ships. A fresh check also clears
a pending install if it finds that the release was withdrawn.

To leave Beta, choose **Stable** in the same place. Your installed
version stays in place until a newer stable release is available. For example,
if you're on `1.2.1-beta.1`, switching back skips `1.2.1-beta.2` and accepts
`1.2.1` when it ships. macOS receives stable releases only.

Packaged builds check [GitHub Releases](https://github.com/sbdeals/Switchyard/releases)
on launch and every six hours. Use **Check for updates…** in the tray to
retry a failed download or verification. **Later** lets the update apply
when you quit. Changing channels cancels a pending install from the previous
channel. A pull request becomes available to the updater only after release.

To verify an update on Windows, compare the newest startup version in
`%APPDATA%\Switchyard\logs\switchyard-desktop.log` with the release.
Keep logs private. A successful installation can still be followed by a
separate Docker startup error.

## Dev

```bash
cd desktop
npm install
npm run typecheck
npm test           # simulated lifecycle, updates, tray and installer metadata
npm start          # build + launch the app
npm run smoke      # headless end-to-end: converge + auto-login proof (exit 0 = pass)
npm run dist       # build the installer locally (no publish)
```

Useful env vars: `SWITCHYARD_DESKTOP_SMOKE=1` (windowless smoke mode),
`SWITCHYARD_DISABLE_GPU=1` / `--gpu-safe` (software rendering — applied
automatically after repeated GPU-process crashes),
`SWITCHYARD_CONFIG` (alternate config path, honored by the cli core).

`scripts/gen-icon.mjs` generates all icons at build time (pure Node, no image
deps). `scripts/ui-shot-main.cjs` renders each status-view state offscreen to
PNGs for docs/design review: `npx electron scripts/ui-shot-main.cjs`.

## Releasing

The desktop app, CLI, dashboard, MCP server and both kits share one version.
Update their manifests and lockfiles, the MCP server version and the matching
heading in [CHANGELOG.md](../CHANGELOG.md). For example, a Windows beta tagged
`v1.2.1-beta.1` uses version `1.2.1-beta.1` and heading `## 1.2.1-beta.1`.
From the repo root, run `node --test scripts/release/*.test.mjs` to check
that the versions agree. Run `npm test` in `desktop/` to check installer metadata.

| Tag | GitHub release | Desktop updater files | npm tag |
| --- | --- | --- | --- |
| `vX.Y.Z` | Stable | `latest.yml` on Windows and `latest-mac.yml` on macOS | `latest` |
| `vX.Y.Z-beta.N` | Windows prerelease | `beta.yml` | `beta` |

Use a nonnegative integer for `N`, starting with `0` or `1`. The beta installer
keeps its versioned name, such as `Switchyard-Setup-1.2.1-beta.1.exe`. A beta
gets its own versioned dashboard image. GitHub Latest, the `latest` Docker tag,
the README download buttons and WinGet stay on stable releases.

The release workflow checks the tag against the CLI and desktop versions.
Only the upstream repository can publish. Both CI and server-test must
pass for the exact tagged commit. Stable uses push checks on `main`.
Beta can use checks on `beta` or `main`, or the checks that a numbered beta
tag starts itself. Pull request checks cannot authorize a release. Published
betas use separate versioned engine and voice images. Local builds keep their
usual helper defaults.

The workflow can resume an unpublished draft with the same tag, channel and
release ID. A published release requires a new version. A moved or deleted tag
blocks the upload. The workflow uploads the installer,
blockmap and channel metadata to a draft GitHub release. For stable versions
it also builds the Mac DMG and ZIP. A clean Windows runner verifies the
installer's size and checksums against the selected feed,
installs it silently and opens the installed app twice in smoke mode. Each run
must sign in and receive HTTP 200 from the dashboard. The runner also tests
the published CLI's MCP viewer, gateway and grant revocation before the
desktop update goes live.

### macOS signing & notarization

The macOS leg signs (Developer ID + hardened runtime, entitlements in
`build/entitlements.mac.plist`) and notarizes when the repo secrets below are
set. **All five are optional as a group**: if they're absent (forks, or before
the certs exist), electron-builder logs a warning, skips signing and
notarization, and still produces a working unsigned build — but macOS
auto-update only works on signed builds.

| Repo secret | What it is |
| --- | --- |
| `CSC_LINK` | Base64 of the Developer ID Application cert as a `.p12` |
| `CSC_KEY_PASSWORD` | Password chosen when exporting that `.p12` |
| `APPLE_ID` | Apple ID email of the developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for that Apple ID |
| `APPLE_TEAM_ID` | 10-character Team ID |

One-time setup (needs a paid Apple Developer Program membership):

1. **Certificate**: in [developer.apple.com](https://developer.apple.com) →
   Certificates, create a **Developer ID Application** certificate (generate a
   CSR via Keychain Access → Certificate Assistant). Download it, import it
   into Keychain Access, then export the certificate **with its private key**
   as a `.p12` (choose an export password → `CSC_KEY_PASSWORD`). Encode it:
   `base64 -i cert.p12 | pbcopy` → `CSC_LINK`.
2. **App-specific password**: at [account.apple.com](https://account.apple.com)
   → Sign-In and Security → App-Specific Passwords, generate one
   → `APPLE_APP_SPECIFIC_PASSWORD` (with the account email as `APPLE_ID`).
3. **Team ID**: developer.apple.com → Membership details
   → `APPLE_TEAM_ID`.
4. Add all five as GitHub **repository secrets** (Settings → Secrets and
   variables → Actions). The next `vX.Y.Z` tag produces a signed, notarized
   DMG/zip, and mac auto-update starts working from that release onward.

### Windows code signing (kills the SmartScreen warning)

Unsigned installers trigger SmartScreen's "Windows protected your PC" (More
info → Run anyway) and browser "not commonly downloaded" warnings. The
release workflow signs the Windows leg when secrets for **any** of the three
identities below are present (checked in this order); with none it builds
unsigned exactly as before.

**Option A — SignPath Foundation (recommended: FREE for open source).**
SignPath signs OSS builds at no cost on their HSM; the publisher on the
certificate reads "SignPath Foundation" and they vouch that the binary was
built from this repo's CI. Switchyard's MIT license satisfies their
OSI-license requirement. One-time setup:

1. Apply at [signpath.org](https://signpath.org) with the repo URL (they
   review that the project is real, released, and actively maintained).
   All maintainers need MFA enabled on GitHub and SignPath.
2. After approval, in the SignPath app create the **project** (artifact
   configuration: a single Windows PE executable) and a **release-signing
   policy**. Note the organization id and both slugs; create a CI API token.
3. Add repository secrets:

| Repo secret | What it is |
| --- | --- |
| `SIGNPATH_API_TOKEN` | CI user API token |
| `SIGNPATH_ORG_ID` | Organization id (GUID) |
| `SIGNPATH_PROJECT_SLUG` | Project slug |
| `SIGNPATH_POLICY_SLUG` | Signing policy slug (e.g. `release-signing`) |

The workflow then builds the exe unpublished, submits it to SignPath, waits
for the signature (release policies typically require a one-click approval
in the SignPath UI — the job pauses until then), regenerates the
blockmap and checksums in `latest.yml` or `beta.yml`, and uploads all
three to the draft release.

**Option B — Azure Trusted Signing.** ~$10/month, SmartScreen trusts it
immediately (no reputation-building period), publisher shows your verified
name. One-time setup:

1. In the [Azure portal](https://portal.azure.com), create a **Trusted
   Signing account** (note its region **endpoint**, e.g.
   `https://eus.codesigning.azure.net`), complete **identity validation**
   (individual or organization), and create a **certificate profile**
   (Public Trust).
2. Create an app registration (service principal) with a client secret and
   give it the **Trusted Signing Certificate Profile Signer** role on the
   account.
3. Add repository secrets — none of the values may contain spaces:

| Repo secret | What it is |
| --- | --- |
| `AZURE_TENANT_ID` | Entra tenant id of the service principal |
| `AZURE_CLIENT_ID` | App registration (client) id |
| `AZURE_CLIENT_SECRET` | Client secret value |
| `AZURE_SIGNING_ENDPOINT` | Trusted Signing regional endpoint URI |
| `AZURE_SIGNING_ACCOUNT` | Trusted Signing account name |
| `AZURE_CERT_PROFILE` | Certificate profile name |

**Option C — classic PFX certificate** (e.g. an OV cert; Certum sells a
discounted open-source one, ~€69/year). SmartScreen keeps warning until the
certificate accumulates reputation, so expect weeks of "Run anyway" even
signed:

| Repo secret | What it is |
| --- | --- |
| `WIN_CSC_LINK` | Base64 of the certificate as a `.pfx` |
| `WIN_CSC_KEY_PASSWORD` | The `.pfx` export password |

The next `vX.Y.Z` tag after adding either set produces a signed
`Switchyard-Setup-<version>.exe`. (Later, once every user is on a signed
build, `win.verifyUpdateCodeSignature`/`publisherName` can be enabled so
auto-updates verify the signature too.)

### winget distribution (free, sidesteps SmartScreen without signing)

SmartScreen's "Windows protected your PC" dialog is triggered by the
mark-of-the-web that browsers stamp on downloaded files. Installers fetched
by `winget install sbdeals.Switchyard` never pass through a browser, so the
dialog simply doesn't appear — signed or not. This doesn't replace signing
(README download buttons still warn until a certificate exists); it adds a
warning-free install path that costs nothing.

The release workflow's `winget` job keeps the manifest current: on every
`vX.Y.Z` tag it submits a version-bump PR to
[microsoft/winget-pkgs](https://github.com/microsoft/winget-pkgs) via
`wingetcreate`, then their automated validation + a moderator merge it
(typically within a day or two). Like the signing legs it's opt-in: without
the secret below the job logs a skip and stays green.

One-time setup:

1. **Bootstrap the package** (the auto-bump job can only *update* an existing
   package). With any published release live, run on a Windows machine:

   ```
   winget install wingetcreate
   wingetcreate new https://github.com/sbdeals/Switchyard/releases/download/vX.Y.Z/Switchyard-Setup-X.Y.Z.exe
   ```

   Use the version-numbered installer URL, **not** the stable
   `…/latest/download/Switchyard-Setup-Windows.exe` alias — winget manifests
   pin an exact URL + SHA-256 per version, and the alias's contents change
   every release. Suggested answers: package identifier `sbdeals.Switchyard`,
   moniker `switchyard`, license `MIT`, installer type is auto-detected
   (NSIS). Let `wingetcreate` submit the PR, then wait for winget-pkgs to
   merge it.
2. **Add the repo secret** `WINGET_TOKEN`: a classic GitHub PAT with the
   `public_repo` scope (it only needs to fork winget-pkgs and open PRs
   there). Each new stable release that becomes Latest then updates the manifest.
