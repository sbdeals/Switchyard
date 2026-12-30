# Recover a Switchyard copy on another computer

`scripts/peer-backup.mjs` packages one approved, completed snapshot into a new encrypted version. It runs offline on Node.js 20 or newer with no dependencies. Optionally use `scripts/copy-to-peer.mjs` to replicate encrypted versions over SSH. The storage computer never needs the recovery key. Run recovery on a trusted, isolated machine.

## Before the first copy

Create separate private directories for your key, completed exports, and outgoing archives. The examples use `private`, `snapshots`, and `versions`. Use a local disk that supports hard links, such as NTFS or APFS. Use a private Windows ACL or owner-only Unix permissions. No other users or processes should be able to modify those paths during a run.

```sh
node scripts/peer-backup.mjs keygen --key-file private/peer.key
```

Do this once. The file contains a random 32-byte key encoded as 64 hex characters. Keep an independent recovery copy in a protected location that remains available if the source computer is lost. Unix key files must have no group or other permissions. Windows inherits the parent folder's ACL. Keep the key out of the snapshot, the archive directory and any folder synchronized to the storage peer. Retain previous keys until their last versions expire. Anyone with the key can read and create archives.

## Save a version

For a dashboard backup, wait for Switchyard's backup test to pass. Approve only the specific timestamped folder you want to replicate.

```sh
node scripts/peer-backup.mjs create --key-file private/peer.key --approved-snapshot snapshots/2026-12-30T12-00-00Z --out versions
```

The tool checks `about.tsv`, `tested.tsv`, and `parts.tsv` for completion, a successful test and no missing parts. It checks each file listed in `SHA256SUMS` against the actual bytes being encrypted. Switchyard may also include unlisted metadata, `apps.tsv`, `README.txt`, and `restore.sh`. The snapshot can contain credentials. Only approve copies from a trusted exporter. Its markers and checksums cannot prove the exporter was trustworthy or included every app.

For one file, provide the SHA-256 digest recorded by your trusted exporter after it finished and verified the snapshot. Replace `EXPECTED_HEX` with those 64 hex characters.

```sh
node scripts/peer-backup.mjs create --key-file private/peer.key --approved-snapshot snapshots/app.sqlite --sha256 EXPECTED_HEX --out versions
```

Use a consistent export, never a live database. A matching digest alone cannot establish database consistency. A [dashboard .syb file](BACKUP_STORAGE.md) retains its original name and encryption. Recovery also requires the original dashboard key.

## Replicate and check

Invoke `create` after each successful backup. Every invocation creates a distinct timestamped `.syp` version, even for repeated input. It flushes and authenticates the entire file before publishing it without replacement. Success writes one JSON line containing `archive`, `sha256` of the encrypted file, `files`, and `bytes` of plaintext. Failure exits nonzero. Ignore `.partial` files.

Copy **only the returned archive** to separate storage. Keep the exact basename, which is authenticated. Compare the destination SHA-256 with the saved receipt before counting a replicated version. Keep that receipt separately so you can detect a missing or older version.

### Optional automatic copies over SSH

Use a trusted SSH alias already configured for noninteractive login, with its host key verified and saved in advance. The source needs OpenSSH and both scripts. The peer needs Node.js 20 or newer on its noninteractive PATH and a private home directory on a disk supporting hard links. Use a dedicated storage account. On Windows check the inherited ACL. Replace `storage-peer` and the filename below.

```sh
node scripts/copy-to-peer.mjs --peer storage-peer --key-file private/peer.key --archive versions/VERSION.syp
node scripts/copy-to-peer.mjs --peer storage-peer --key-file private/peer.key --versions versions
```

The first command copies one version. The second approves every published `.syp` in the specified directory for that peer, including future versions. Dedicate the directory to one key and destination. Partial files and subdirectory contents are ignored. If the Mac peer uses `/opt/homebrew/bin/node`, append `--remote-node homebrew`. Files go under `.switchyard-peer-backups` in the remote account's home. Only an isolated test folder named `sy-smoke-` followed by a UUID can override that destination via `--remote-dir`.

The sender authenticates the local archive, requires strict SSH host checking and batch mode, and disables agent forwarding. It streams ciphertext from the verified file handle. The receiver writes a private temporary file and compares its on-disk SHA-256 with the local digest before publishing. An existing match skips upload. A conflicting file remains untouched and causes a failure. The JSON report gives `copied`, `skipped`, `failed` and a receipt for each successful version. A nonzero exit needs attention. Check the local archive with `verify`, the SSH alias, the peer's Node path, disk space and directory permissions. The receiver only cleans up its own temporary file.

To opt in to retries, run the second command manually twice and confirm the second report skips the matching files. Then schedule that same command with absolute paths under the account that owns the key and SSH configuration. On Windows use Task Scheduler with `node.exe` as the program and the script path and flags as arguments. On macOS use a LaunchAgent with the executable, script path and flags in `ProgramArguments`. For example, run hourly, avoid overlapping runs, save the JSON results and alert on a nonzero exit. Keep local versions through outages. The next successful run catches up by rechecking each version, including those already on the peer. Full checks read every archive on both computers.

Neither command installs a schedule, captures live data, prunes published versions or configures write-once storage. The exporter must still create snapshots and invoke `create` after verification. A trusted peer's receipt records a point-in-time check. Enforce retention and protection against deletion separately, and periodically rehearse a restore from the peer.

## Rehearse recovery

On the isolated recovery host, retrieve the archive and the independent key through separate channels. Substitute the exact filename for `VERSION.syp`.

```sh
node scripts/peer-backup.mjs verify --key-file private/peer.key --archive versions/VERSION.syp
node scripts/peer-backup.mjs restore --key-file private/peer.key --archive versions/VERSION.syp --to recovery
```

`verify` authenticates the manifest and all contents without writing plaintext. Compare the reported archive digest with the original receipt. `restore` repeats verification before creating a new directory, then authenticates each record while extracting. The parent directory must exist. The destination must not exist, even if empty. It contains the original snapshot basename, including the timestamp folder for dashboard copies. Never use a partial restore after an error or interruption. Retry in another new directory.

The tool never runs recovered scripts, opens databases or expands nested archives. It restores ordinary files and directories without executable bits, ownership or timestamps. Verify the database or application separately on a disposable target. A successful archive check alone cannot establish that an app starts or that all required secrets are available.

## Format and limits

The `SYP1` envelope starts with four ASCII magic bytes and the unsigned 32-bit big-endian manifest length. Record zero holds the UTF-8 JSON list of `{path, size}` entries, with `null` size for directories. Remaining records hold each file in order, split into 1 MiB chunks with a short last chunk as needed. Each record contains a fresh 12-byte random nonce, AES-256-GCM ciphertext and a 16-byte tag. Associated data is UTF-8 `SYP1 BASENAME INDEX` using the archive basename and zero-based decimal record index. Archive size and creation time are visible.

The manifest and each validation metadata file are limited to 4 MiB each. Up to 20,000 entries and three path components including the snapshot name are supported. Names use ASCII letters, digits, spaces, dots, underscores and hyphens. Windows device names, trailing dots or spaces, case collisions, links and special files are rejected.
