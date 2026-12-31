# Linked computers

Open **Switchyard - Linked computers** from the Windows desktop or Start menu, or from the **Applications** folder in your Mac home folder. Desktop builds with the integration also show **Linked computers** in the tray. The companion runs at sign-in and works while Docker is stopped. If it missed sign-in, opening the shortcut starts it again. Closing the page leaves the link running.

## Pair once

1. On the Mac, choose **Get a code**.
2. On Windows, enter the eight digits and choose **Pair**.
3. Check the computer name and code on the Mac, then choose **Approve link**.

The code expires in five minutes. The computers remember each other and reconnect on the trusted network after interruptions. The **Connection** section shows each computer and its available memory. One process still needs to fit on a single machine.

**Connection settings → Sharing** pauses shared jobs and backup transfers. **Unlink computer** revokes this pairing. A new pairing starts with its own workspace and approvals. Save any recoveries you need before unlinking. Unlinking does not erase previously stored data on either computer.

## What stays available

| Data or work | When the other computer goes offline |
| --- | --- |
| Project notes | Existing replicated notes stay available. Add notes locally. When the network returns, both histories merge by record ID. A new note can be lost if the only computer holding it is permanently lost before sync. |
| Replicated checks | Each machine keeps progress. Once a worker is unavailable, the survivor can recompute missing parts. A network split can cause redundant computation. Each result counts once. |
| Selected folders and SQLite snapshots | The survivor opens the latest verified version in a fresh read-only directory. If that version fails validation, it tries an earlier version and shows a warning. Existing projects stay untouched. |
| Enrolled Docker HTTP services | The survivor routes safe reads to its healthy copy. For the PostgREST trial a failed web container can also fail over writes while both database copies remain in sync. Losing a whole computer pauses writes. |
| Enrolled local model | The text endpoint uses a matching healthy model on the other computer. Responses are buffered so a partial answer never gets combined with a second answer. |
| Dashboard exports | Opt in under **Included projects and folders**. These exports can include application secrets. Recovery is manual and scripts never run automatically. |

**Work and models → Test connection** runs a repeatable calculation across available slots. **Choose files** checks up to 128 selected files totaling 1 MiB. Both devices receive those bytes for the job after confirmation. The Agent’s separate [model-sharing path](compute-peer.md) still requires a model server. Pairing alone never grants access to a desktop, shell or arbitrary file.

## Backups and recovery

The linked workspace is included automatically. **Included projects and folders → Add folder** uses the local operating system’s folder picker. Choose only projects you trust the other computer to recover. Git projects include tracked working files, including unstaged edits. Untracked files, ignored paths, local environment files, common credentials and agent configuration are excluded. Other folders also omit generated dependencies and build directories. Plain text can still contain sensitive information. Linked paths, live databases inside folders and unsupported archive entries cause a visible error for that source.

The companion checks for changes every five minutes, on reconnection and after workspace changes. Unchanged content does not create a new version. **Back up now** requests a full recheck. A remote receipt requires the other computer to authenticate the archive. The other computer holds a separate copy of the recovery key in its private account storage. Anyone with access to that account may be able to recover the data. Keep a separate off-site copy for loss of both devices.

**Recover a backup** restores a chosen incoming version into a new folder. **Copies on the other computer** shows outgoing versions and verification times. Each pairing retains up to 256 versions or 10 GiB of encrypted archives per computer by default. Full storage stops new copies and displays a warning. The service does not silently discard earlier versions. Decrypted recovery folders consume additional space.

Sharing pauses take effect immediately for new requests. Resume sharing on both devices to catch up. An offline device cannot receive a revocation or deletion until it reconnects. Shell tasks and deployments stay on the original machine. A safe database promotion still requires consistent replication and a way to prevent another writer from committing changes.

## Live services

Expand **Work and models**. Each enrolled service lists its local address and the computer currently serving requests. Use **Copy API key** to authorize an application on that computer. Keep this credential private. Each computer has its own keys. Replacing the pairing disables the previous enrollment. The local endpoint on a powered-off computer is unreachable. Use the endpoint on the surviving computer.

The [isolated two-host drill](../scripts/ha/README.md) uses independent Docker engines. It includes a matching text model and two PostgreSQL databases, each with its own read-only standby. Review the [workload guide](failover-compatibility.md) before moving an existing application. Connecting computers alone does not enroll other deployments or copy their secrets.

## Installation for maintainers

The current Windows and macOS build is an optional per-user companion. Use Node 24.12 or newer, Git, OpenSSH and the platform OpenSSL. Windows uses the installation of OpenSSL supplied with Git for Windows. The initiating computer must already have a verified, noninteractive OpenSSH alias to the other computer. The alias must support both directions of loopback TCP forwarding. The remote command expects a POSIX shell. No LAN listener or SSH key is created.

From a trusted checkout, provision the Mac first.

```sh
node scripts/cluster/install.mjs install --name "Mac mini" --slots 4
```

Provision the Windows side with the existing verified alias in place of `office-mac`.

```powershell
node scripts/cluster/install.mjs install --name Windows --slots 2 --connect-to office-mac
```

The setup options apply only on first installation. For an update, run `node scripts/cluster/install.mjs install` without options on both machines. The installer checks previously managed files before replacing them. The `restart` and `stop` actions target only this companion. The `uninstall` action removes managed launchers and software and retains the pairing data and backups.

**Upgrade both companions together.** The updated TLS handshake is incompatible with older companions. Sharing pauses until both sides run the updated version. Keep the existing pairing and identity files in place. No key export or new pairing code is required for an existing pair.

The companions exchange only public certificates over the SSH tunnel before starting mutual TLS 1.3 on the same connection. Each uses the other's self-signed certificate as its sole trust anchor for that connection. An existing pairing also requires the saved certificate fingerprint. The first pairing uses the verified SSH connection, a single-use code and approval on both computers. Requests, including the pairing code, travel only after the TLS handshake. Private keys stay on their original computers.

Local storage lives in `%LOCALAPPDATA%\Switchyard\Cluster` and `~/Library/Application Support/Switchyard/Cluster`. The local interface uses loopback port 49560. The authenticated service uses loopback 49561 and the bidirectional tunnel uses loopback 49562. The local page requires a launcher-issued session. Opening the bare port or a bookmark does not grant access. Both accounts must be signed in and awake to exchange new changes.

## Verification

Run `node --test scripts/cluster/*.test.mjs` with the paths expanded on the local machine. The test suite uses temporary directories and disposable identities. Set `SWITCHYARD_TEST_CHECKOUT=1` to add a local byte comparison against a full working checkout. For a two-device drill, start a check, wait for replication, interrupt only its originating companion and watch the other device. Verify the job result, restored file contents and a known database record. Restart the original, confirm the same pairing, check the offline edits and repeat in the other direction.
